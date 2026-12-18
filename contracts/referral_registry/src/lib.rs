#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, vec,
    Address, BytesN, Env, IntoVal, String, Symbol, Val,
};

const WELCOME_BONUS_POINTS: u64 = 5;
const WELCOME_BONUS_TOKENS: i128 = 1_0000000;
const REFERRAL_BET_POINTS: u64 = 3;
/// Default lifetime XLM a single referrer can earn (#804): 1,000 XLM in stroops.
const DEFAULT_EARNINGS_CAP: i128 = 1_000 * 10_000_000;
/// Display names are leaderboard labels: 1..=32 characters (#1151).
const MAX_DISPLAY_NAME_LEN: u32 = 32;
/// Default referrals-per-referrer cap (#1150). Zero disables the guard.
const DEFAULT_REFERRAL_LIMIT: u32 = 0;
/// Most referral links `register_referral` follows above the chosen referrer
/// when checking that the chain does not lead back to the registering user
/// (#803). A chain of exactly this many links is still checked to its top.
pub const MAX_REFERRAL_CHAIN_DEPTH: u32 = 32;

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ReferralError {
    AlreadyInitialized = 1,
    NotInitialized     = 2,
    UnauthorizedCaller = 3,
    AlreadyRegistered  = 4,
    SelfReferral       = 5,
    NotAdmin           = 6,
    NoPendingAdmin     = 7,
    InvalidCap         = 8,
    InvalidName        = 9,  // display name empty or over MAX_DISPLAY_NAME_LEN (#1151)
    ReferralLimitReached = 10, // referrer already at the configured max (#1150)
    NotRegistered      = 11, // no profile: set_display_name (#1151), admin clear (#1152)
    /// The referrer's chain leads back to the registering user (#803).
    ReferralCycle      = 12,
    /// The referrer's chain is deeper than `MAX_REFERRAL_CHAIN_DEPTH`, so it
    /// could not be proven cycle-free (#803).
    ReferralChainTooDeep = 13,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Admin,
    PendingAdmin,
    MarketContract,
    // ── Legacy per-user keys (pre-Lever-A) — still READ for users who
    //    registered before the upgrade. New registrations no longer write these.
    Referrer(Address),
    DisplayName(Address),
    Registered(Address),
    // ── Lever A: one packed entry per NEW registrant (display_name + referrer).
    //    Existence of this key implies "registered". Cuts a first-time
    //    registration from 3 new entries to 1.
    Profile(Address),
    // ReferralCount/Earnings are the REFERRER's counters (a different user),
    // updated in place — kept as separate keys (not part of the registrant pack).
    ReferralCount(Address),
    ReferralEarnings(Address),
    TokenContract,
    LeaderboardContract,
    XlmSacContract,
    EarningsCap,
    ReferralLimit, // u32: max referrals per referrer; 0 = unlimited (#1150)
}

// Lever A: packed registrant profile — one storage slot instead of three.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UserProfile {
    pub display_name: String,
    pub referrer:     Option<Address>,
}

#[contractevent(topics = ["referral", "registered"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReferralRegisteredEvent {
    pub user: Address,
    pub display_name: String,
    pub referrer: Option<Address>,
}

#[contractevent(topics = ["referral", "display_name_set"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisplayNameSetEvent {
    pub user: Address,
    pub display_name: String,
}

#[contractevent(topics = ["referral", "display_name_cleared"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisplayNameClearedEvent {
    pub user: Address,
    pub cleared_by: Address,
}

#[contractevent(topics = ["referral", "credited"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReferralCreditedEvent {
    pub user: Address,
    pub referrer: Option<Address>,
    pub amount: i128,
}

#[contract]
pub struct ReferralRegistryContract;

#[contractimpl]
impl ReferralRegistryContract {
    pub fn initialize(
        env: Env,
        admin: Address,
        market_contract: Address,
        token_contract: Address,
        leaderboard_contract: Address,
        xlm_sac: Address,
    ) -> Result<(), ReferralError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(ReferralError::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::MarketContract, &market_contract);
        env.storage().instance().set(&DataKey::TokenContract, &token_contract);
        env.storage().instance().set(&DataKey::LeaderboardContract, &leaderboard_contract);
        env.storage().instance().set(&DataKey::XlmSacContract, &xlm_sac);
        Ok(())
    }

    // ── Upgradeability & Config (admin only) ──────────────────────────────────

    /// Replace this contract's WASM bytecode in place. Admin only.
    pub fn upgrade(env: Env, admin: Address, new_wasm_hash: BytesN<32>) -> Result<(), ReferralError> {
        Self::require_admin(&env, &admin)?;
        admin.require_auth();
        env.deployer().update_current_contract_wasm(new_wasm_hash);
        Ok(())
    }

    /// Correct the native XLM SAC address set at initialize time. Admin only.
    pub fn set_xlm_sac(env: Env, admin: Address, xlm_sac: Address) -> Result<(), ReferralError> {
        Self::require_admin(&env, &admin)?;
        admin.require_auth();
        env.storage().instance().set(&DataKey::XlmSacContract, &xlm_sac);
        Ok(())
    }

    /// Set the lifetime XLM (in stroops) each referrer can earn. Admin only.
    /// Zero stops referral payouts; lowering it never claws back past earnings. (#804)
    pub fn set_earnings_cap(env: Env, admin: Address, cap: i128) -> Result<(), ReferralError> {
        Self::require_admin(&env, &admin)?;
        admin.require_auth();
        if cap < 0 { return Err(ReferralError::InvalidCap); }
        env.storage().instance().set(&DataKey::EarningsCap, &cap);
        Ok(())
    }

    /// Configure the maximum referrals one referrer may accumulate (#1150).
    /// Zero (the default) disables the guard entirely.
    pub fn set_referral_limit(env: Env, admin: Address, limit: u32) -> Result<(), ReferralError> {
        Self::require_admin(&env, &admin)?;
        admin.require_auth();
        env.storage().instance().set(&DataKey::ReferralLimit, &limit);
        Ok(())
    }

    /// Replace the caller's own display name (#1151). Same length rules as
    /// registration; an event announces the new label for indexer refresh.
    pub fn set_display_name(
        env: Env,
        user: Address,
        display_name: String,
    ) -> Result<(), ReferralError> {
        user.require_auth();
        let mut profile = Self::load_profile(&env, &user)
            .ok_or(ReferralError::NotRegistered)?;
        if Self::display_name_len(&display_name) == 0
            || Self::display_name_len(&display_name) > MAX_DISPLAY_NAME_LEN {
            return Err(ReferralError::InvalidName);
        }
        profile.display_name = display_name.clone();
        env.storage().persistent().set(&DataKey::Profile(user.clone()), &profile);
        if env.storage().persistent().has(&DataKey::DisplayName(user.clone())) {
            env.storage().persistent().set(&DataKey::DisplayName(user.clone()), &display_name);
        }
        DisplayNameSetEvent { user, display_name }.publish(&env);
        Ok(())
    }

    /// Remove an abusive or impersonating display name (#1152). Admin only.
    /// The profile entry survives with an empty name so the leaderboard and
    /// indexer refresh to a blank label; an event announces the clear.
    pub fn clear_display_name(env: Env, admin: Address, user: Address) -> Result<(), ReferralError> {
        Self::require_admin(&env, &admin)?;
        admin.require_auth();
        let mut profile = Self::load_profile(&env, &user)
            .ok_or(ReferralError::NotRegistered)?;
        profile.display_name = String::from_str(&env, "");
        env.storage().persistent().set(&DataKey::Profile(user.clone()), &profile);
        // Legacy registrants keep a DisplayName key; blank it too so every read
        // path (packed Profile and legacy fallback) agrees on the cleared state.
        if env.storage().persistent().has(&DataKey::DisplayName(user.clone())) {
            env.storage().persistent().set(
                &DataKey::DisplayName(user.clone()),
                &String::from_str(&env, ""),
            );
        }
        DisplayNameClearedEvent { user, cleared_by: admin }.publish(&env);
        Ok(())
    }

    /// Two-step admin transfer, step 1: current admin nominates `new_admin`.
    pub fn propose_admin(env: Env, admin: Address, new_admin: Address) -> Result<(), ReferralError> {
        Self::require_admin(&env, &admin)?;
        admin.require_auth();
        env.storage().instance().set(&DataKey::PendingAdmin, &new_admin);
        Ok(())
    }

    /// Two-step admin transfer, step 2: the nominee accepts and becomes admin.
    pub fn accept_admin(env: Env, new_admin: Address) -> Result<(), ReferralError> {
        new_admin.require_auth();
        let pending: Address = env.storage().instance().get(&DataKey::PendingAdmin)
            .ok_or(ReferralError::NoPendingAdmin)?;
        if pending != new_admin { return Err(ReferralError::NotAdmin); }
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        Ok(())
    }

    pub fn register_referral(
        env: Env,
        user: Address,
        display_name: String,
        referrer: Option<Address>,
    ) -> Result<(), ReferralError> {
        user.require_auth();
        if Self::is_registered(env.clone(), user.clone()) {
            return Err(ReferralError::AlreadyRegistered);
        }
        if Self::display_name_len(&display_name) == 0
            || Self::display_name_len(&display_name) > MAX_DISPLAY_NAME_LEN {
            return Err(ReferralError::InvalidName);
        }
        if let Some(ref ref_addr) = referrer {
            Self::check_referral_chain(&env, &user, ref_addr)?;
            let limit = Self::get_referral_limit(env.clone());
            if limit > 0 && Self::get_referral_count(env.clone(), ref_addr.clone()) >= limit {
                return Err(ReferralError::ReferralLimitReached);
            }
        }
        // Lever A: write ONE packed Profile entry (display_name + referrer)
        // instead of the three legacy keys (Registered + DisplayName + Referrer).
        // Existence of Profile(user) is what is_registered() now checks.
        env.storage().persistent().set(
            &DataKey::Profile(user.clone()),
            &UserProfile { display_name: display_name.clone(), referrer: referrer.clone() },
        );
        // The referrer's counter is a DIFFERENT user's entry — update in place.
        if let Some(ref ref_addr) = referrer {
            let count: u32 = env.storage().persistent()
                .get(&DataKey::ReferralCount(ref_addr.clone())).unwrap_or(0);
            env.storage().persistent()
                .set(&DataKey::ReferralCount(ref_addr.clone()), &(count + 1));
        }

        ReferralRegisteredEvent {
            user: user.clone(),
            display_name,
            referrer: referrer.clone(),
        }
        .publish(&env);

        let this = env.current_contract_address();
        let leaderboard: Address = env.storage().instance().get(&DataKey::LeaderboardContract).unwrap();
        let _: Val = env.invoke_contract(
            &leaderboard,
            &Symbol::new(&env, "reward_bonus"),
            vec![&env,
                this.into_val(&env),
                user.into_val(&env),
                WELCOME_BONUS_POINTS.into_val(&env),
                WELCOME_BONUS_TOKENS.into_val(&env),
            ],
        );
        Ok(())
    }

    /// Pay `referral_fee` to the user's referrer and return true. With no referrer,
    /// or when the payment would take them past the earnings cap (#804), return the
    /// whole fee to the market and return false. The fee is never split, because the
    /// market books it from this bool alone.
    pub fn credit(
        env: Env,
        caller: Address,
        user: Address,
        referral_fee: i128,
    ) -> Result<bool, ReferralError> {
        caller.require_auth();
        Self::require_market_contract(&env, &caller)?;
        // Lever A: resolve referrer via packed Profile (new) or legacy key (old).
        let payee = Self::load_profile(&env, &user)
            .and_then(|p| p.referrer)
            .map(|r| (Self::get_earnings(env.clone(), r.clone()), r))
            .filter(|(earned, _)| earned.saturating_add(referral_fee) <= Self::get_earnings_cap(env.clone()));
        match payee {
            Some((earnings, ref_addr)) => {
                let xlm_sac: Address = env.storage().instance().get(&DataKey::XlmSacContract).unwrap();
                token::Client::new(&env, &xlm_sac).transfer(
                    &env.current_contract_address(), &ref_addr, &referral_fee,
                );
                let leaderboard: Address = env.storage().instance().get(&DataKey::LeaderboardContract).unwrap();
                let _: Val = env.invoke_contract(
                    &leaderboard,
                    &Symbol::new(&env, "add_bonus_pts"),
                    vec![&env, env.current_contract_address().into_val(&env), ref_addr.clone().into_val(&env), REFERRAL_BET_POINTS.into_val(&env)],
                );
                env.storage().persistent()
                    .set(&DataKey::ReferralEarnings(ref_addr.clone()), &(earnings + referral_fee));
                ReferralCreditedEvent {
                    user,
                    referrer: Some(ref_addr),
                    amount: referral_fee,
                }
                .publish(&env);
                Ok(true)
            }
            None => {
                if referral_fee > 0 {
                    let xlm_sac: Address = env.storage().instance().get(&DataKey::XlmSacContract).unwrap();
                    token::Client::new(&env, &xlm_sac).transfer(
                        &env.current_contract_address(), &caller, &referral_fee,
                    );
                }
                ReferralCreditedEvent {
                    user,
                    referrer: None,
                    amount: referral_fee,
                }
                .publish(&env);
                Ok(false)
            }
        }
    }

 
    fn load_profile(env: &Env, user: &Address) -> Option<UserProfile> {
        if let Some(p) = env.storage().persistent()
            .get::<DataKey, UserProfile>(&DataKey::Profile(user.clone())) {
            return Some(p);
        }
        // Legacy fallback: reconstruct a profile from the old keys.
        if env.storage().persistent().get::<DataKey, bool>(&DataKey::Registered(user.clone())).unwrap_or(false) {
            let display_name = env.storage().persistent()
                .get(&DataKey::DisplayName(user.clone()))
                .unwrap_or_else(|| String::from_str(env, ""));
            let referrer = env.storage().persistent().get(&DataKey::Referrer(user.clone()));
            return Some(UserProfile { display_name, referrer });
        }
        None
    }

    pub fn get_referrer(env: Env, user: Address) -> Option<Address> {
        Self::load_profile(&env, &user).and_then(|p| p.referrer)
    }

    pub fn get_display_name(env: Env, user: Address) -> String {
        Self::load_profile(&env, &user)
            .map(|p| p.display_name)
            .unwrap_or_else(|| String::from_str(&env, ""))
    }

    pub fn get_referral_count(env: Env, user: Address) -> u32 {
        env.storage().persistent().get(&DataKey::ReferralCount(user)).unwrap_or(0)
    }

    pub fn get_earnings(env: Env, user: Address) -> i128 {
        env.storage().persistent().get(&DataKey::ReferralEarnings(user)).unwrap_or(0)
    }

    pub fn get_earnings_cap(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::EarningsCap).unwrap_or(DEFAULT_EARNINGS_CAP)
    }

    pub fn has_referrer(env: Env, user: Address) -> bool {
        Self::get_referrer(env, user).is_some()
    }

    pub fn is_registered(env: Env, user: Address) -> bool {
        Self::load_profile(&env, &user).is_some()
    }

    /// Reject a referrer that would make the referral graph cyclic (#803):
    /// the user themselves (A -> A), or anyone whose referrer chain leads back
    /// to the user (A -> B -> A, A -> B -> C -> A, ...).
    ///
    /// The user is not registered yet, so they have no referrer of their own:
    /// if they appear in `referrer`'s chain at all, they are its topmost entry.
    /// That is only possible if somebody already named them as a referrer,
    /// which `ReferralCount(user)` records, so the common case costs one read
    /// and only users who were referenced before registering walk the chain.
    fn check_referral_chain(env: &Env, user: &Address, referrer: &Address) -> Result<(), ReferralError> {
        if referrer == user {
            return Err(ReferralError::SelfReferral);
        }
        if Self::get_referral_count(env.clone(), user.clone()) == 0 {
            return Ok(());
        }
        let mut current = referrer.clone();
        // One read per link, plus the read that finds the chain's top.
        for _ in 0..=MAX_REFERRAL_CHAIN_DEPTH {
            match Self::load_profile(env, &current).and_then(|p| p.referrer) {
                None => return Ok(()),
                Some(next) if next == *user => return Err(ReferralError::ReferralCycle),
                Some(next) => current = next,
            }
        }
        Err(ReferralError::ReferralChainTooDeep)
    }

    fn display_name_len(name: &String) -> u32 {
        name.len()
    }

    pub fn get_referral_limit(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::ReferralLimit).unwrap_or(DEFAULT_REFERRAL_LIMIT)
    }

    fn require_market_contract(env: &Env, caller: &Address) -> Result<(), ReferralError> {
        let market: Address = env.storage().instance().get(&DataKey::MarketContract)
            .ok_or(ReferralError::NotInitialized)?;
        if *caller != market {
            return Err(ReferralError::UnauthorizedCaller);
        }
        Ok(())
    }

    fn require_admin(env: &Env, caller: &Address) -> Result<(), ReferralError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin)
            .ok_or(ReferralError::NotInitialized)?;
        if *caller != admin {
            return Err(ReferralError::NotAdmin);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
