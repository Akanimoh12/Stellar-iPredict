#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Env, Event, String,
};

// Import sibling contracts for inter-contract testing
use ipredict_token::IPredictTokenContract;
use leaderboard::LeaderboardContract;

// ── Test Helpers ──────────────────────────────────────────────────────────────

struct TestSetup {
    env: Env,
    client: ReferralRegistryContractClient<'static>,
    admin: Address,
    market: Address,
    token_id: Address,
    leaderboard_id: Address,
    xlm_sac_id: Address,
    referral_id: Address,
    // Used by the ipredict_token minter/approve tests (#1148, #1149).
    token_client: ipredict_token::IPredictTokenContractClient<'static>,
    market_id: Address,
}

fn setup() -> TestSetup {
    let env = Env::default();
    env.mock_all_auths();
    env.budget().reset_unlimited();

    let admin = Address::generate(&env);
    let market = Address::generate(&env);

    // Deploy IPredictToken
    let token_id = env.register_contract(None, IPredictTokenContract);
    let token_client = ipredict_token::IPredictTokenContractClient::new(&env, &token_id);
    token_client.initialize(
        &admin,
        &String::from_str(&env, "IPREDICT"),
        &String::from_str(&env, "IPRED"),
        &7u32,
    );

    // Deploy Leaderboard
    let leaderboard_id = env.register_contract(None, LeaderboardContract);
    let leaderboard_client = leaderboard::LeaderboardContractClient::new(&env, &leaderboard_id);

    // Deploy ReferralRegistry
    let referral_id = env.register_contract(None, ReferralRegistryContract);
    let referral_client = ReferralRegistryContractClient::new(&env, &referral_id);

    // Initialize Leaderboard: market + referral as authorized callers
    leaderboard_client.initialize(&admin, &market, &referral_id);

    // Lever G: leaderboard mints the welcome bonus internally now, so it needs
    // the token address and minter authorization (mirrors mainnet upgrade).
    leaderboard_client.set_token(&admin, &token_id);
    token_client.set_minter(&leaderboard_id);
    // Legacy: referral no longer mints directly, kept harmless.
    token_client.set_minter(&referral_id);
    // The market contract is a minter on mainnet too (#1148 tests expect it).
    token_client.set_minter(&market);

    // Register a SAC for native XLM
    let xlm_sac_id = env.register_stellar_asset_contract(admin.clone());

    // Initialize referral registry
    referral_client.initialize(&admin, &market, &token_id, &leaderboard_id, &xlm_sac_id);

    TestSetup {
        env,
        client: referral_client,
        admin,
        market: market.clone(),
        token_id,
        leaderboard_id,
        xlm_sac_id,
        referral_id,
        token_client,
        market_id: market,
    }
}

// ── 1. Register with display name + custom referrer ───────────────────────────

#[test]
fn test_register_with_referrer() {
    let t = setup();
    let user = Address::generate(&t.env);
    let referrer = Address::generate(&t.env);

    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "CryptoKing"),
        &Some(referrer.clone()),
    );

    let event = ReferralRegisteredEvent {
        user: user.clone(),
        display_name: String::from_str(&t.env, "CryptoKing"),
        referrer: Some(referrer.clone()),
    };
    assert_eq!(
        t.env.events().all().filter_by_contract(&t.referral_id),
        vec![&t.env, (
            t.referral_id.clone(),
            event.topics(&t.env),
            event.data(&t.env),
        )],
    );

    assert!(t.client.is_registered(&user));
    assert_eq!(t.client.get_referrer(&user), Some(referrer.clone()));
    assert!(t.client.has_referrer(&user));
    assert_eq!(t.client.get_referral_count(&referrer), 1);
}

// ── 2. Register with display name + no referrer ──────────────────────────────

#[test]
fn test_register_no_referrer() {
    let t = setup();
    let user = Address::generate(&t.env);

    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "JustBetting"),
        &no_ref,
    );

    assert!(t.client.is_registered(&user));
    assert_eq!(t.client.get_referrer(&user), None);
    assert!(!t.client.has_referrer(&user));
}

// ── 3. Welcome bonus: 5 pts + 1 IPREDICT on registration ─────────────────────

#[test]
fn test_welcome_bonus() {
    let t = setup();
    let user = Address::generate(&t.env);

    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "NewUser"),
        &no_ref,
    );

    // Leaderboard: 5 welcome points, no win/loss impact
    let lb_client = leaderboard::LeaderboardContractClient::new(&t.env, &t.leaderboard_id);
    assert_eq!(lb_client.get_points(&user), 5);
    let stats = lb_client.get_stats(&user);
    assert_eq!(stats.won_bets, 0);
    assert_eq!(stats.lost_bets, 0);

    // Token: 1 IPREDICT (7 decimals)
    let tok_client = ipredict_token::IPredictTokenContractClient::new(&t.env, &t.token_id);
    assert_eq!(tok_client.balance(&user), 1_0000000);
}

// ── 4. Reject self-referral ──────────────────────────────────────────────────

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_reject_self_referral() {
    let t = setup();
    let user = Address::generate(&t.env);

    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "SelfRef"),
        &Some(user.clone()),
    );
}

// ── 5. Reject double registration ────────────────────────────────────────────

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_reject_double_registration() {
    let t = setup();
    let user = Address::generate(&t.env);

    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "First"),
        &no_ref,
    );

    // Second registration should fail
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "Second"),
        &no_ref,
    );
}

// ── 6. Display name stored and retrievable ───────────────────────────────────

#[test]
fn test_display_name() {
    let t = setup();
    let user = Address::generate(&t.env);

    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "CryptoKing"),
        &no_ref,
    );

    assert_eq!(
        t.client.get_display_name(&user),
        String::from_str(&t.env, "CryptoKing"),
    );

    // Unregistered user gets empty string
    let nobody = Address::generate(&t.env);
    assert_eq!(
        t.client.get_display_name(&nobody),
        String::from_str(&t.env, ""),
    );
}

// ── 7. Credit routes fee to referrer + 3 bonus points ────────────────────────

#[test]
fn test_credit_with_referrer() {
    let t = setup();
    let user = Address::generate(&t.env);
    let referrer = Address::generate(&t.env);

    // Register user with referrer
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "BetFan"),
        &Some(referrer.clone()),
    );

    // Fund the referral contract with XLM so it can pay out
    let sac_admin = StellarAssetClient::new(&t.env, &t.xlm_sac_id);
    sac_admin.mint(&t.referral_id, &100_0000000_i128); // 100 XLM

    let referral_fee: i128 = 5_000_000; // 0.5 XLM

    // Call credit from market contract
    let result = t.client.credit(&t.market, &user, &referral_fee);
    assert!(result);

    let event = ReferralCreditedEvent {
        user: user.clone(),
        referrer: Some(referrer.clone()),
        amount: referral_fee,
    };
    assert_eq!(
        t.env.events().all().filter_by_contract(&t.referral_id),
        vec![&t.env, (
            t.referral_id.clone(),
            event.topics(&t.env),
            event.data(&t.env),
        )],
    );

    // Referrer received the XLM
    let xlm_client = TokenClient::new(&t.env, &t.xlm_sac_id);
    assert_eq!(xlm_client.balance(&referrer), referral_fee);

    // Referrer got 3 leaderboard bonus points
    let lb_client = leaderboard::LeaderboardContractClient::new(&t.env, &t.leaderboard_id);
    assert_eq!(lb_client.get_points(&referrer), 3);

    // Earnings tracked
    assert_eq!(t.client.get_earnings(&referrer), referral_fee);
}

// ── 8. Credit returns false when no custom referrer ──────────────────────────

#[test]
fn test_credit_no_referrer() {
    let t = setup();
    let user = Address::generate(&t.env);

    // Register without referrer
    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "Solo"),
        &no_ref,
    );

    // In real flow, prediction_market transfers referral_fee to this contract
    // before calling credit. Mirror that here.
    let sac_admin = StellarAssetClient::new(&t.env, &t.xlm_sac_id);
    sac_admin.mint(&t.referral_id, &10_0000000_i128);

    let xlm_client = TokenClient::new(&t.env, &t.xlm_sac_id);
    let market_bal_before = xlm_client.balance(&t.market);

    let result = t.client.credit(&t.market, &user, &5_000_000);
    assert!(!result);

    let event = ReferralCreditedEvent {
        user: user.clone(),
        referrer: None,
        amount: 5_000_000,
    };
    assert_eq!(
        t.env.events().all().filter_by_contract(&t.referral_id),
        vec![&t.env, (
            t.referral_id.clone(),
            event.topics(&t.env),
            event.data(&t.env),
        )],
    );

    // Fee returned to caller (market contract)
    assert_eq!(xlm_client.balance(&t.market), market_bal_before + 5_000_000);
}

// ── 8b. Credit returns false for completely unregistered user ─────────────────

#[test]
fn test_credit_unregistered_user() {
    let t = setup();
    let user = Address::generate(&t.env);

    // In real flow, prediction_market transfers referral_fee to this contract first
    let sac_admin = StellarAssetClient::new(&t.env, &t.xlm_sac_id);
    sac_admin.mint(&t.referral_id, &10_0000000_i128);

    let xlm_client = TokenClient::new(&t.env, &t.xlm_sac_id);
    let market_bal_before = xlm_client.balance(&t.market);

    let result = t.client.credit(&t.market, &user, &5_000_000);
    assert!(!result);

    // Fee returned to caller (market contract)
    assert_eq!(xlm_client.balance(&t.market), market_bal_before + 5_000_000);
}

// ── 9. Earnings accumulation across multiple credits ─────────────────────────

#[test]
fn test_earnings_accumulation() {
    let t = setup();
    let user = Address::generate(&t.env);
    let referrer = Address::generate(&t.env);

    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "Bettor"),
        &Some(referrer.clone()),
    );

    // Fund the referral contract with XLM
    let sac_admin = StellarAssetClient::new(&t.env, &t.xlm_sac_id);
    sac_admin.mint(&t.referral_id, &1000_0000000_i128); // 1000 XLM

    // Multiple credits
    t.client.credit(&t.market, &user, &5_000_000_i128); // 0.5 XLM
    t.client.credit(&t.market, &user, &3_000_000_i128); // 0.3 XLM
    t.client.credit(&t.market, &user, &2_000_000_i128); // 0.2 XLM

    assert_eq!(t.client.get_earnings(&referrer), 10_000_000_i128); // 1.0 XLM total
}

// ── 10. Referrer bonus points accumulate (3 per referred bet) ────────────────

#[test]
fn test_referrer_bonus_points_accumulate() {
    let t = setup();
    let user = Address::generate(&t.env);
    let referrer = Address::generate(&t.env);

    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "Bettor"),
        &Some(referrer.clone()),
    );

    // Fund
    let sac_admin = StellarAssetClient::new(&t.env, &t.xlm_sac_id);
    sac_admin.mint(&t.referral_id, &1000_0000000_i128);

    // 3 credits → 3 × 3 = 9 bonus pts for referrer
    t.client.credit(&t.market, &user, &5_000_000_i128);
    t.client.credit(&t.market, &user, &5_000_000_i128);
    t.client.credit(&t.market, &user, &5_000_000_i128);

    let lb_client = leaderboard::LeaderboardContractClient::new(&t.env, &t.leaderboard_id);
    assert_eq!(lb_client.get_points(&referrer), 9); // 3 × 3 pts
}

// ── 11. Referral count tracking ──────────────────────────────────────────────

#[test]
fn test_referral_count_tracking() {
    let t = setup();
    let referrer = Address::generate(&t.env);

    // 3 users register with the same referrer
    for _ in 0..3 {
        let user = Address::generate(&t.env);
        t.client.register_referral(
            &user,
            &String::from_str(&t.env, "Buddy"),
            &Some(referrer.clone()),
        );
    }

    assert_eq!(t.client.get_referral_count(&referrer), 3);
}

// ── 12. Double initialization rejected ───────────────────────────────────────

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn test_double_init_rejected() {
    let t = setup();

    // Second init should fail
    let market2 = Address::generate(&t.env);
    t.client.initialize(
        &t.admin,
        &market2,
        &t.token_id,
        &t.leaderboard_id,
        &t.xlm_sac_id,
    );
}

// ── Lever A: lazy migration — a user stored under the OLD key layout must still
//    be fully readable after the upgrade (Registered + DisplayName + Referrer). ──
#[test]
fn test_legacy_user_still_readable() {
    let s = setup();
    let legacy_user = Address::generate(&s.env);
    let legacy_ref = Address::generate(&s.env);

    // Simulate a pre-upgrade registration by writing the OLD keys directly.
    s.env.as_contract(&s.referral_id, || {
        s.env.storage().persistent().set(&DataKey::Registered(legacy_user.clone()), &true);
        s.env.storage().persistent().set(
            &DataKey::DisplayName(legacy_user.clone()),
            &String::from_str(&s.env, "OldTimer"),
        );
        s.env.storage().persistent().set(&DataKey::Referrer(legacy_user.clone()), &legacy_ref);
    });

    // All read paths must resolve via the legacy fallback.
    assert!(s.client.is_registered(&legacy_user));
    assert_eq!(s.client.get_display_name(&legacy_user), String::from_str(&s.env, "OldTimer"));
    assert_eq!(s.client.get_referrer(&legacy_user), Some(legacy_ref.clone()));
    assert!(s.client.has_referrer(&legacy_user));

    // And a legacy user must NOT be able to double-register under the new scheme.
    let res = s.client.try_register_referral(
        &legacy_user,
        &String::from_str(&s.env, "OldTimer"),
        &None,
    );
    assert!(res.is_err());
}

// A legacy user with NO referrer (only Registered + DisplayName) reads correctly.
#[test]
fn test_legacy_user_without_referrer() {
    let s = setup();
    let legacy_user = Address::generate(&s.env);
    s.env.as_contract(&s.referral_id, || {
        s.env.storage().persistent().set(&DataKey::Registered(legacy_user.clone()), &true);
        s.env.storage().persistent().set(
            &DataKey::DisplayName(legacy_user.clone()),
            &String::from_str(&s.env, "Solo"),
        );
    });
    assert!(s.client.is_registered(&legacy_user));
    assert_eq!(s.client.get_referrer(&legacy_user), None);
    assert!(!s.client.has_referrer(&legacy_user));
}

// ── Earnings cap per referrer (#804) ─────────────────────────────────────────

/// Register a new user under `referrer`.
fn referred_user(t: &TestSetup, referrer: &Address) -> Address {
    let user = Address::generate(&t.env);
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "Bettor"),
        &Some(referrer.clone()),
    );
    user
}

/// Mirror place_bet: move the fee into the registry, then credit it.
fn fund_and_credit(t: &TestSetup, user: &Address, fee: i128) -> bool {
    StellarAssetClient::new(&t.env, &t.xlm_sac_id).mint(&t.referral_id, &fee);
    t.client.credit(&t.market, user, &fee)
}

#[test]
fn test_earnings_cap_is_inclusive_and_returns_excess_fee_to_market() {
    let t = setup();
    let referrer = Address::generate(&t.env);
    // Two users under one referrer: the cap covers the whole referral tree.
    let (first, second) = (referred_user(&t, &referrer), referred_user(&t, &referrer));
    let xlm = TokenClient::new(&t.env, &t.xlm_sac_id);
    let lb = leaderboard::LeaderboardContractClient::new(&t.env, &t.leaderboard_id);
    t.client.set_earnings_cap(&t.admin, &10_000_000);

    assert!(fund_and_credit(&t, &first, 6_000_000));
    assert!(fund_and_credit(&t, &second, 4_000_000)); // lands exactly on the cap
    assert!(!fund_and_credit(&t, &second, 1)); // one stroop over

    let event = ReferralCreditedEvent {
        user: second,
        referrer: None,
        amount: 1,
    };
    assert_eq!(
        t.env.events().all().filter_by_contract(&t.referral_id),
        vec![
            &t.env,
            (
                t.referral_id.clone(),
                event.topics(&t.env),
                event.data(&t.env)
            )
        ],
    );
    assert_eq!(t.client.get_earnings(&referrer), 10_000_000);
    assert_eq!(xlm.balance(&referrer), 10_000_000);
    assert_eq!(xlm.balance(&t.market), 1);
    assert_eq!(xlm.balance(&t.referral_id), 0);
    assert_eq!(lb.get_points(&referrer), 6); // no bonus points for the capped bet
}

#[test]
fn test_earnings_cap_is_per_referrer() {
    let t = setup();
    let (capped, fresh) = (Address::generate(&t.env), Address::generate(&t.env));
    let (a, b) = (referred_user(&t, &capped), referred_user(&t, &fresh));
    t.client.set_earnings_cap(&t.admin, &5_000_000);

    assert!(fund_and_credit(&t, &a, 5_000_000));
    assert!(!fund_and_credit(&t, &a, 5_000_000));
    assert!(fund_and_credit(&t, &b, 5_000_000));
}

#[test]
fn test_earnings_cap_can_be_raised_lowered_and_zeroed() {
    let t = setup();
    let referrer = Address::generate(&t.env);
    let user = referred_user(&t, &referrer);
    assert_eq!(t.client.get_earnings_cap(), 1_000 * 10_000_000);

    t.client.set_earnings_cap(&t.admin, &0);
    assert!(!fund_and_credit(&t, &user, 5_000_000));
    t.client.set_earnings_cap(&t.admin, &5_000_000);
    assert!(fund_and_credit(&t, &user, 5_000_000));

    // Below what was already earned: payouts stop, past earnings stay.
    t.client.set_earnings_cap(&t.admin, &1_000_000);
    assert!(!fund_and_credit(&t, &user, 1));
    assert_eq!(t.client.get_earnings(&referrer), 5_000_000);
}

#[test]
fn test_set_earnings_cap_rejects_non_admin_and_negative() {
    let t = setup();
    let rando = Address::generate(&t.env);
    assert_eq!(
        t.client.try_set_earnings_cap(&rando, &1),
        Err(Ok(ReferralError::NotAdmin))
    );
    assert_eq!(
        t.client.try_set_earnings_cap(&t.admin, &-1),
        Err(Ok(ReferralError::InvalidCap))
    );
    assert_eq!(t.client.get_earnings_cap(), 1_000 * 10_000_000);
}

// ── #1150: max referrals per referrer ─────────────────────────────────────────

#[test]
fn test_referral_limit_rejects_registration_past_the_cap() {
    let t = setup();
    let referrer = Address::generate(&t.env);

    t.client.set_referral_limit(&t.admin, &2);
    assert_eq!(t.client.get_referral_limit(), 2);

    for _ in 0..2 {
        let user = Address::generate(&t.env);
        t.client.register_referral(
            &user,
            &String::from_str(&t.env, "Capped"),
            &Some(referrer.clone()),
        );
    }
    assert_eq!(t.client.get_referral_count(&referrer), 2);

    // Third referral is rejected with the dedicated limit error.
    let extra = Address::generate(&t.env);
    assert_eq!(
        t.client.try_register_referral(
            &extra,
            &String::from_str(&t.env, "Over"),
            &Some(referrer.clone()),
        ),
        Err(Ok(ReferralError::ReferralLimitReached))
    );
    assert_eq!(t.client.get_referral_count(&referrer), 2);

    // Limit of 0 disables the guard.
    t.client.set_referral_limit(&t.admin, &0);
    t.client.register_referral(
        &extra,
        &String::from_str(&t.env, "Over"),
        &Some(referrer.clone()),
    );
    assert_eq!(t.client.get_referral_count(&referrer), 3);
}

#[test]
fn test_set_referral_limit_rejects_non_admin() {
    let t = setup();
    let rando = Address::generate(&t.env);
    assert_eq!(
        t.client.try_set_referral_limit(&rando, &5),
        Err(Ok(ReferralError::NotAdmin))
    );
    assert_eq!(t.client.get_referral_limit(), 0);
}

// ── #1151: user-owned display name updates ───────────────────────────────────

#[test]
fn test_set_display_name_by_owner_updates_and_emits_event() {
    let t = setup();
    let user = Address::generate(&t.env);
    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "TypoName"),
        &no_ref,
    );

    let thirty_two: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ012345"; // 32 bytes
    let long_name = String::from_bytes(&t.env, thirty_two);

    t.client.set_display_name(&user, &long_name);
    assert_eq!(t.client.get_display_name(&user), long_name);

    let event = DisplayNameSetEvent {
        user: user.clone(),
        display_name: long_name,
    };
    assert_eq!(
        t.env.events().all().filter_by_contract(&t.referral_id),
        vec![&t.env, (
            t.referral_id.clone(),
            event.topics(&t.env),
            event.data(&t.env),
        )],
    );
}

#[test]
fn test_set_display_name_enforces_length_bounds() {
    let t = setup();
    let user = Address::generate(&t.env);
    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "Valid"),
        &no_ref,
    );

    let empty = String::from_str(&t.env, "");
    assert_eq!(
        t.client.try_set_display_name(&user, &empty),
        Err(Ok(ReferralError::InvalidName))
    );

    let too_long = String::from_bytes(&t.env, b"0123456789012345678901234567890123"); // 33 bytes
    assert_eq!(
        t.client.try_set_display_name(&user, &too_long),
        Err(Ok(ReferralError::InvalidName))
    );

    // Registration itself now validates names too.
    let late = Address::generate(&t.env);
    assert_eq!(
        t.client.try_register_referral(&late, &empty, &no_ref),
        Err(Ok(ReferralError::InvalidName))
    );
}

#[test]
fn test_set_display_name_rejects_unregistered_caller() {
    let t = setup();
    let nobody = Address::generate(&t.env);
    assert_eq!(
        t.client.try_set_display_name(
            &nobody,
            &String::from_str(&t.env, "Ghost"),
        ),
        Err(Ok(ReferralError::NotRegistered))
    );
}

// ── #1148 / #1149: token minter enumeration and approve expiration ───────────
// These exercise the ipredict_token contract through its client, which this
// suite already deploys, keeping the token-side regression tests alongside the
// registry tests that share the same fixture.

#[test]
fn test_get_minters_reflects_add_and_remove() {
    let t = setup();
    // setup() authorizes leaderboard, market and referral as minters.
    let minters = t.token_client.get_minters();
    assert_eq!(minters.len(), 3);
    let has = |v: &soroban_sdk::Vec<Address>, a: Address| v.iter().any(|m| m == a);
    assert!(has(&minters, t.leaderboard_id.clone()));
    assert!(has(&minters, t.market_id.clone()));
    assert!(has(&minters, t.referral_id.clone()));

    t.token_client.remove_minter(&t.market_id);
    let after_remove = t.token_client.get_minters();
    assert_eq!(after_remove.len(), 2);
    assert!(!has(&after_remove, t.market_id.clone()));

    t.token_client.set_minter(&t.market_id);
    let after_add = t.token_client.get_minters();
    assert_eq!(after_add.len(), 3);
    assert!(has(&after_add, t.market_id.clone()));
}

#[test]
fn test_set_minter_beyond_max_fails_with_dedicated_error() {
    let t = setup();
    // Three minters already exist; push the bounded set to its cap of 16.
    for _ in 3..16 {
        let extra = Address::generate(&t.env);
        t.token_client.set_minter(&extra);
    }
    assert_eq!(t.token_client.get_minters().len(), 16);

    let overflow = Address::generate(&t.env);
    assert_eq!(
        t.token_client.try_set_minter(&overflow),
        Err(Ok(ipredict_token::TokenError::TooManyMinters))
    );
    assert_eq!(t.token_client.get_minters().len(), 16);

    // Removing one frees a slot again.
    t.token_client.remove_minter(&t.referral_id);
    t.token_client.set_minter(&overflow);
    assert_eq!(t.token_client.get_minters().len(), 16);
}

#[test]
#[should_panic(expected = "Error(Contract, #9)")]
fn test_approve_with_past_expiration_and_nonzero_amount_rejected() {
    let t = setup();
    let owner = Address::generate(&t.env);
    let spender = Address::generate(&t.env);
    let now = t.env.ledger().sequence();

    t.token_client.approve(&owner, &spender, &100_i128, &(now - 1));
}

#[test]
fn test_approve_with_past_expiration_and_zero_amount_allowed() {
    let t = setup();
    let owner = Address::generate(&t.env);
    let spender = Address::generate(&t.env);
    let now = t.env.ledger().sequence();

    // Zero amount is the revoke form: no expiration sanity check applies.
    t.token_client.approve(&owner, &spender, &0_i128, &(now - 1));
    assert_eq!(t.token_client.allowance(&owner, &spender), 0);

    // A future expiration still stores the full allowance.
    t.token_client.approve(&owner, &spender, &250_i128, &(now + 1_000));
    assert_eq!(t.token_client.allowance(&owner, &spender), 250);
}

// ── #1152: admin clear of an abusive display name ───────────────────────────

#[test]
fn test_admin_clears_display_name_and_emits_event() {
    let t = setup();
    let user = Address::generate(&t.env);
    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "OffensiveName"),
        &no_ref,
    );

    t.client.clear_display_name(&t.admin, &user);

    assert_eq!(t.client.get_display_name(&user), String::from_str(&t.env, ""));
    // Registration itself survives the clear.
    assert!(t.client.is_registered(&user));

    let event = DisplayNameClearedEvent {
        user: user.clone(),
        cleared_by: t.admin.clone(),
    };
    assert_eq!(
        t.env.events().all().filter_by_contract(&t.referral_id),
        vec![&t.env, (
            t.referral_id.clone(),
            event.topics(&t.env),
            event.data(&t.env),
        )],
    );
}

#[test]
fn test_clear_display_name_rejects_non_admin() {
    let t = setup();
    let user = Address::generate(&t.env);
    let rando = Address::generate(&t.env);
    let no_ref: Option<Address> = None;
    t.client.register_referral(
        &user,
        &String::from_str(&t.env, "Victim"),
        &no_ref,
    );
    assert_eq!(
        t.client.try_clear_display_name(&rando, &user),
        Err(Ok(ReferralError::NotAdmin))
    );
    assert_eq!(
        t.client.get_display_name(&user),
        String::from_str(&t.env, "Victim")
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #11)")] // NotRegistered
fn test_clear_display_name_rejects_unregistered_user() {
    let t = setup();
    let nobody = Address::generate(&t.env);
    t.client.clear_display_name(&t.admin, &nobody);
}

// Legacy-layout coverage: a pre-upgrade registrant is clearable too.
#[test]
fn test_admin_clears_legacy_display_name() {
    let t = setup();
    let legacy_user = Address::generate(&t.env);
    t.env.as_contract(&t.referral_id, || {
        t.env.storage().persistent().set(&DataKey::Registered(legacy_user.clone()), &true);
        t.env.storage().persistent().set(
            &DataKey::DisplayName(legacy_user.clone()),
            &String::from_str(&t.env, "LegacyAbuser"),
        );
    });
    t.client.clear_display_name(&t.admin, &legacy_user);
    assert_eq!(
        t.client.get_display_name(&legacy_user),
        String::from_str(&t.env, "")
    );
    assert!(t.client.is_registered(&legacy_user));
}

// ── #802: display name length cap at registration ───────────────────────────
// register_referral enforces MAX_DISPLAY_NAME_LEN bytes via InvalidName (#1151).

fn name_of_len(env: &Env, len: usize) -> String {
    let bytes = [b'a'; 64];
    String::from_bytes(env, &bytes[..len])
}

#[test]
fn test_display_name_at_limit_is_accepted() {
    let t = setup();
    let user = Address::generate(&t.env);
    let name = name_of_len(&t.env, MAX_DISPLAY_NAME_LEN as usize);
    t.client.register_referral(&user, &name, &None);
    assert_eq!(t.client.get_display_name(&user), name);
}

#[test]
fn test_display_name_over_limit_is_rejected() {
    let t = setup();
    let user = Address::generate(&t.env);
    let res = t.client.try_register_referral(
        &user,
        &name_of_len(&t.env, MAX_DISPLAY_NAME_LEN as usize + 1),
        &None,
    );
    assert_eq!(res, Err(Ok(ReferralError::InvalidName)));
    assert!(!t.client.is_registered(&user));
}

#[test]
fn test_display_name_limit_counts_bytes() {
    let t = setup();
    let user = Address::generate(&t.env);
    // 17 two-byte characters = 34 bytes: under 32 characters, over 32 bytes.
    let name = String::from_str(&t.env, "ééééééééééééééééé");
    assert_eq!(name.len(), 34);
    let res = t.client.try_register_referral(&user, &name, &None);
    assert_eq!(res, Err(Ok(ReferralError::InvalidName)));
}

// ── #803: self referral and referral cycles ──────────────────────────────────

fn register(t: &TestSetup, user: &Address, referrer: Option<&Address>) {
    t.client.register_referral(user, &String::from_str(&t.env, "u"), &referrer.cloned());
}

#[test]
fn test_self_referral_returns_error_and_registers_nothing() {
    let t = setup();
    let user = Address::generate(&t.env);
    let res = t.client.try_register_referral(
        &user,
        &String::from_str(&t.env, "SelfRef"),
        &Some(user.clone()),
    );
    assert_eq!(res, Err(Ok(ReferralError::SelfReferral)));
    assert!(!t.client.is_registered(&user));
    assert_eq!(t.client.get_referral_count(&user), 0);
}

#[test]
fn test_two_party_cycle_is_rejected() {
    let t = setup();
    let a = Address::generate(&t.env);
    let b = Address::generate(&t.env);

    register(&t, &a, Some(&b)); // A -> B, B not registered yet
    let res = t.client.try_register_referral(
        &b,
        &String::from_str(&t.env, "B"),
        &Some(a.clone()), // B -> A would close A -> B -> A
    );
    assert_eq!(res, Err(Ok(ReferralError::ReferralCycle)));
    assert!(!t.client.is_registered(&b));
    assert_eq!(t.client.get_referral_count(&a), 0);
}

#[test]
fn test_longer_cycle_is_rejected() {
    let t = setup();
    let a = Address::generate(&t.env);
    let b = Address::generate(&t.env);
    let c = Address::generate(&t.env);

    register(&t, &a, Some(&b)); // A -> B
    register(&t, &b, Some(&c)); // B -> C
    let res = t.client.try_register_referral(
        &c,
        &String::from_str(&t.env, "C"),
        &Some(a.clone()), // C -> A would close A -> B -> C -> A
    );
    assert_eq!(res, Err(Ok(ReferralError::ReferralCycle)));
    assert!(!t.client.is_registered(&c));
}

#[test]
fn test_referenced_user_may_join_an_unrelated_chain() {
    let t = setup();
    let a = Address::generate(&t.env);
    let b = Address::generate(&t.env);
    let x = Address::generate(&t.env);
    let y = Address::generate(&t.env);

    register(&t, &a, Some(&b)); // B has been referenced before registering
    register(&t, &x, Some(&y)); // unrelated chain X -> Y
    register(&t, &b, Some(&x)); // B -> X -> Y: no cycle
    assert_eq!(t.client.get_referrer(&b), Some(x.clone()));
    assert_eq!(t.client.get_referral_count(&x), 1);
}

#[test]
fn test_cycle_check_follows_legacy_referrers() {
    let t = setup();
    let legacy = Address::generate(&t.env);
    let newcomer = Address::generate(&t.env);

    // Pre-upgrade registration: legacy -> newcomer, stored under the old keys.
    t.env.as_contract(&t.referral_id, || {
        t.env.storage().persistent().set(&DataKey::Registered(legacy.clone()), &true);
        t.env.storage().persistent().set(&DataKey::Referrer(legacy.clone()), &newcomer);
        t.env.storage().persistent().set(&DataKey::ReferralCount(newcomer.clone()), &1u32);
    });

    let res = t.client.try_register_referral(
        &newcomer,
        &String::from_str(&t.env, "N"),
        &Some(legacy.clone()),
    );
    assert_eq!(res, Err(Ok(ReferralError::ReferralCycle)));
}

/// Build C0 -> C1 -> ... -> C(len), registering C0..C(len-1); returns C0.
fn build_chain(t: &TestSetup, len: u32) -> Address {
    let first = Address::generate(&t.env);
    let mut current = first.clone();
    for _ in 0..len {
        let next = Address::generate(&t.env);
        register(t, &current, Some(&next));
        current = next;
    }
    first
}

#[test]
fn test_chain_within_depth_limit_is_accepted() {
    let t = setup();
    let x = Address::generate(&t.env);
    register(&t, &Address::generate(&t.env), Some(&x)); // X referenced before registering

    let head = build_chain(&t, MAX_REFERRAL_CHAIN_DEPTH);
    register(&t, &x, Some(&head));
    assert_eq!(t.client.get_referrer(&x), Some(head));
}

#[test]
fn test_chain_beyond_depth_limit_is_rejected_for_referenced_user() {
    let t = setup();
    let x = Address::generate(&t.env);
    register(&t, &Address::generate(&t.env), Some(&x)); // X referenced before registering

    let head = build_chain(&t, MAX_REFERRAL_CHAIN_DEPTH + 1);
    let res = t.client.try_register_referral(
        &x,
        &String::from_str(&t.env, "X"),
        &Some(head.clone()),
    );
    assert_eq!(res, Err(Ok(ReferralError::ReferralChainTooDeep)));

    // A user nobody has referenced can never close a cycle: no walk needed.
    let fresh = Address::generate(&t.env);
    register(&t, &fresh, Some(&head));
    assert_eq!(t.client.get_referrer(&fresh), Some(head));
}
