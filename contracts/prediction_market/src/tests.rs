// #797: This file is the canonical test module for prediction_market.
// The duplicate mod test (src/test.rs) has been consolidated here.
// All new tests should be added to this file only.
#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events, Ledger, LedgerInfo},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, Env, Event, String, Val, Vec,
};

use ipredict_token::IPredictTokenContract;
use leaderboard::LeaderboardContract;
use referral_registry::ReferralRegistryContract;

// â”€â”€ Test Infrastructure â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

pub(crate) struct TestSetup {
    pub(crate) env: Env,
    pub(crate) client: PredictionMarketContractClient<'static>,
    pub(crate) admin: Address,
    pub(crate) market_id: Address,
    pub(crate) token_id: Address,
    pub(crate) leaderboard_id: Address,
    pub(crate) referral_id: Address,
    pub(crate) xlm_sac_id: Address,
    pub(crate) xlm_admin: StellarAssetClient<'static>,
    pub(crate) xlm: TokenClient<'static>,
    pub(crate) token_client: ipredict_token::IPredictTokenContractClient<'static>,
    pub(crate) leaderboard_client: leaderboard::LeaderboardContractClient<'static>,
    pub(crate) referral_client: referral_registry::ReferralRegistryContractClient<'static>,
}

pub(crate) fn setup() -> TestSetup {
    let env = Env::default();
    env.mock_all_auths();
    env.budget().reset_unlimited();

    env.ledger().set(LedgerInfo {
        timestamp: 1_000_000,
        protocol_version: 26,
        sequence_number: 100,
        network_id: Default::default(),
        base_reserve: 10,
        min_temp_entry_ttl: 100,
        min_persistent_entry_ttl: 100,
        max_entry_ttl: 10_000_000,
    });

    let admin = Address::generate(&env);

    let xlm_sac_id = env.register_stellar_asset_contract(admin.clone());
    let xlm_admin = StellarAssetClient::new(&env, &xlm_sac_id);
    let xlm = TokenClient::new(&env, &xlm_sac_id);

    let token_id = env.register_contract(None, IPredictTokenContract);
    let token_client = ipredict_token::IPredictTokenContractClient::new(&env, &token_id);
    token_client.initialize(
        &admin,
        &String::from_str(&env, "IPREDICT"),
        &String::from_str(&env, "IPRED"),
        &7u32,
    );

    let leaderboard_id = env.register_contract(None, LeaderboardContract);
    let leaderboard_client = leaderboard::LeaderboardContractClient::new(&env, &leaderboard_id);

    let referral_id = env.register_contract(None, ReferralRegistryContract);
    let referral_client = referral_registry::ReferralRegistryContractClient::new(&env, &referral_id);

    let market_id = env.register_contract(None, PredictionMarketContract);
    let client = PredictionMarketContractClient::new(&env, &market_id);

    client.initialize(&admin, &token_id, &referral_id, &leaderboard_id, &xlm_sac_id);
    leaderboard_client.initialize(&admin, &market_id, &referral_id);
    referral_client.initialize(&admin, &market_id, &token_id, &leaderboard_id, &xlm_sac_id);

    // Lever G: the leaderboard now mints IPRED internally (one cross-call from
    // market/referral instead of two). It must know the token AND be authorized
    // as a minter. This mirrors the exact mainnet upgrade sequence.
    leaderboard_client.set_token(&admin, &token_id);
    token_client.set_minter(&leaderboard_id);
    // Legacy minter auths kept harmless (market/referral no longer mint directly).
    token_client.set_minter(&market_id);
    token_client.set_minter(&referral_id);

    TestSetup {
        env,
        client,
        admin,
        market_id,
        token_id,
        leaderboard_id,
        referral_id,
        xlm_sac_id,
        xlm_admin,
        xlm,
        token_client,
        leaderboard_client,
        referral_client,
    }
}


pub fn check_invariant(t: &TestSetup) {
    let contract_balance = t.xlm.balance(&t.market_id);
    let acc_fees = t.client.get_accumulated_fees();
    
    let mut outstanding_stakes: i128 = 0;
    let mut escrowed_bonds: i128 = 0;
    // Floor division in payouts leaves < 1 stroop per unclaimed winner in the contract
    let mut rounding_slack: i128 = 0;

    let market_count = t.client.get_market_count();
    for id in 1..=market_count {
        let market = t.client.get_market(&id);
        
        // Oracle bonds
        if let Ok(Ok(submission)) = t.client.try_get_oracle_submission(&id) {
            match submission.state {
                OracleState::Finalized => {}
                _ => {
                    escrowed_bonds += submission.bond;
                    escrowed_bonds += submission.challenger_bond;
                }
            }
        }
        
        // Stakes
        if market.cancelled {
            if let Ok(Ok(bettors)) = t.client.try_get_market_bettors(&id) {
                for bettor in bettors.into_iter() {
                    outstanding_stakes += t.client.get_bet_gross(&id, &bettor);
                }
            }
        } else if market.resolved {
            let winning_side = if market.outcome { market.total_yes } else { market.total_no };
            if winning_side > 0 {
                let total_pool = market.total_yes + market.total_no;
                if let Ok(Ok(bettors)) = t.client.try_get_market_bettors(&id) {
                    for bettor in bettors.into_iter() {
                        if let Ok(Ok(bet)) = t.client.try_get_bet(&id, &bettor) {
                            if bet.is_yes == market.outcome && !bet.claimed {
                                outstanding_stakes += (bet.amount * total_pool) / winning_side;
                                rounding_slack += 1;
                            }
                        }
                    }
                }
            }
        } else {
            outstanding_stakes += market.total_yes + market.total_no;
        }
    }
    
    let accounted = outstanding_stakes + escrowed_bonds + acc_fees;
    let surplus = contract_balance - accounted;
    assert!(
        surplus >= 0 && surplus <= rounding_slack,
        "Invariant violation! Balance: {}, Accounted: {} (Stakes: {}, Bonds: {}, Fees: {})",
        contract_balance, accounted, outstanding_stakes, escrowed_bonds, acc_fees
    );
}


impl Drop for TestSetup {
    fn drop(&mut self) {
        // Do not check invariant if we are already panicking (to avoid double panics)
        check_invariant(self);
    }
}

pub(crate) fn fund_user(t: &TestSetup, user: &Address, amount: i128) {
    t.xlm_admin.mint(user, &amount);
}

pub(crate) fn create_test_market(t: &TestSetup) -> u64 {
    t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Will BTC hit 100k?"),
        &String::from_str(&t.env, "https://example.com/btc.png"),
        &Category::Crypto,
        &3600_u64,
    )
}

/// Place one bet on each side so the market clears the resolution liquidity floor (#794).
pub(crate) fn seed_both_sides(t: &TestSetup, market_id: u64) {
    for is_yes in [true, false] {
        let who = Address::generate(&t.env);
        fund_user(t, &who, 200_0000000);
        // Equal to the common 50 XLM test stake, so pool payouts divide exactly for check_invariant
        t.client.place_bet(&who, &market_id, &is_yes, &50_0000000_i128);
    }
}

pub(crate) fn advance_time(env: &Env, secs: u64) {
    let current = env.ledger().timestamp();
    env.ledger().set(LedgerInfo {
        timestamp: current + secs,
        protocol_version: 26,
        sequence_number: env.ledger().sequence() + 1,
        network_id: Default::default(),
        base_reserve: 10,
        min_temp_entry_ttl: 100,
        min_persistent_entry_ttl: 100,
        max_entry_ttl: 10_000_000,
    });
}

// â”€â”€ 1. Initialize â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_initialize() {
    let t = setup();
    assert_eq!(t.client.get_market_count(), 0);
    assert_eq!(t.client.get_accumulated_fees(), 0);
}

// â”€â”€ 2. Create market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_create_market() {
    let t = setup();
    let id = create_test_market(&t);
    assert_eq!(id, 1);
    assert_eq!(t.client.get_market_count(), 1);

    let market = t.client.get_market(&id);
    assert_eq!(market.total_yes, 0);
    assert_eq!(market.total_no, 0);
    assert!(!market.resolved);
    assert!(!market.cancelled);
    assert_eq!(market.bet_count, 0);
}

// â”€â”€ 3. Place YES bet â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_place_yes_bet() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);

    t.client.place_bet(&user, &id, &true, &100_0000000_i128);

    let market = t.client.get_market(&id);
    assert_eq!(market.total_yes, 98_0000000);
    assert_eq!(market.total_no, 0);
    assert_eq!(market.bet_count, 1);

    let bet = t.client.get_bet(&id, &user);
    assert_eq!(bet.amount, 98_0000000);
    assert!(bet.is_yes);
    assert!(!bet.claimed);

    // Gross tracked correctly
    assert_eq!(t.client.get_bet_gross(&id, &user), 100_0000000);
}

// â”€â”€ 4. Place NO bet â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_place_no_bet() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);

    t.client.place_bet(&user, &id, &false, &100_0000000_i128);

    let market = t.client.get_market(&id);
    assert_eq!(market.total_yes, 0);
    assert_eq!(market.total_no, 98_0000000);
}

// â”€â”€ 5. Fee: full 2% to AccumulatedFees when no referrer â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_fee_full_2_percent_no_referrer() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);

    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    assert_eq!(t.client.get_accumulated_fees(), 2_0000000);
}

// â”€â”€ 6. Fee split with referrer â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_fee_split_with_referrer() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    let referrer = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);

    t.referral_client.register_referral(
        &user,
        &String::from_str(&t.env, "Bettor"),
        &Some(referrer.clone()),
    );

    t.client.place_bet(&user, &id, &true, &100_0000000_i128);

    assert_eq!(t.client.get_accumulated_fees(), 1_5000000);
    assert_eq!(t.xlm.balance(&referrer), 5000000);
    assert_eq!(t.leaderboard_client.get_points(&referrer), 3);
}

// â”€â”€ 7. Reject bet on expired market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #5)")]
fn test_reject_bet_expired_market() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    advance_time(&t.env, 3601);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
}

// â”€â”€ 8. Reject bet on resolved market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #7)")]
fn test_reject_bet_resolved_market() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);

    let user2 = Address::generate(&t.env);
    fund_user(&t, &user2, 200_0000000);
    t.client.place_bet(&user2, &id, &false, &50_0000000_i128);
}

// â”€â”€ 9. Reject bet on cancelled market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #8)")]
fn test_reject_bet_cancelled_market() {
    let t = setup();
    let id = create_test_market(&t);
    t.client.cancel_market(&t.admin, &id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
}

// â”€â”€ 10. Reject bet below minimum â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #10)")]
fn test_reject_bet_below_minimum() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &5_000_000_i128);
}

// â”€â”€ 11. Increase existing position â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_increase_position_same_side() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 500_0000000);

    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    assert_eq!(t.client.get_bet(&id, &user).amount, 98_0000000);

    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    assert_eq!(t.client.get_bet(&id, &user).amount, 98_0000000 + 49_0000000);

    // Gross tracks full input (both bets)
    assert_eq!(t.client.get_bet_gross(&id, &user), 150_0000000);

    let market = t.client.get_market(&id);
    assert_eq!(market.total_yes, 98_0000000 + 49_0000000);
    assert_eq!(market.bet_count, 1);
}

// â”€â”€ 12. Reject opposite-side bet â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #11)")]
fn test_reject_opposite_side_bet() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 500_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    t.client.place_bet(&user, &id, &false, &50_0000000_i128);
}

// â”€â”€ 13. Resolve market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_resolve_market() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    let market = t.client.get_market(&id);
    assert!(market.resolved);
    assert!(market.outcome);
}

// â”€â”€ 14. Resolver (non-admin) can resolve â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_resolver_can_resolve() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);

    let resolver = Address::generate(&t.env);
    t.client.add_resolver(&t.admin, &resolver);
    assert!(t.client.is_resolver(&resolver));
    assert_eq!(t.client.get_resolvers(), soroban_sdk::vec![&t.env, resolver.clone()]);

    advance_time(&t.env, 3601);
    t.client.resolve_market(&resolver, &id, &true);

    let market = t.client.get_market(&id);
    assert!(market.resolved);
}

#[test]
fn test_resolver_registry_removes_addresses() {
    let t = setup();
    let first = Address::generate(&t.env);
    let second = Address::generate(&t.env);
    t.client.add_resolver(&t.admin, &first);
    t.client.add_resolver(&t.admin, &second);
    t.client.remove_resolver(&t.admin, &first);

    assert_eq!(t.client.get_resolvers(), soroban_sdk::vec![&t.env, second]);
    assert!(!t.client.is_resolver(&first));
}

// â”€â”€ 15. Non-resolver cannot resolve â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #16)")]
fn test_reject_resolve_market_non_resolver() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    advance_time(&t.env, 3601);
    let rando = Address::generate(&t.env);
    t.client.resolve_market(&rando, &id, &true);
}

// â”€â”€ 16. Reject double resolution â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #7)")]
fn test_reject_double_resolution() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    t.client.resolve_market(&t.admin, &id, &false);
}

// â”€â”€ 17. Claim-style cancel: admin marks cancelled, bettors pull refunds â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_cancel_market_claim_style_refund() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);

    let alice_before = t.xlm.balance(&alice);
    let bob_before = t.xlm.balance(&bob);

    t.client.place_bet(&alice, &id, &true, &100_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &50_0000000_i128);

    // Admin cancels â€” O(1) gas, no transfers here
    t.client.cancel_market(&t.admin, &id);
    assert!(t.client.get_market(&id).cancelled);

    // Fees should be zeroed from AccumulatedFees since market is cancelled
    // (fees are returned to bettors via cancel_refund)
    let acc_fees_after_cancel = t.client.get_accumulated_fees();
    assert_eq!(acc_fees_after_cancel, 0);

    // Each bettor pulls their own gross refund
    let alice_refund = t.client.cancel_refund(&alice, &id);
    assert_eq!(alice_refund, 100_0000000); // full gross (100 XLM)
    assert_eq!(t.xlm.balance(&alice), alice_before);

    let bob_refund = t.client.cancel_refund(&bob, &id);
    assert_eq!(bob_refund, 50_0000000); // full gross (50 XLM)
    assert_eq!(t.xlm.balance(&bob), bob_before);
}

// â”€â”€ 18. Cancel refund is idempotent â€” double refund rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #13)")]
fn test_cancel_refund_double_claim_rejected() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    t.client.cancel_market(&t.admin, &id);
    t.client.cancel_refund(&user, &id);
    t.client.cancel_refund(&user, &id); // should fail: NoBetFound (gross zeroed)
}

// â”€â”€ 19. cancel_refund on non-cancelled market rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #19)")]
fn test_cancel_refund_non_cancelled_rejected() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    // Market NOT cancelled â€” should return MarketNotCancelled
    t.client.cancel_refund(&user, &id);
}

// â”€â”€ 20. Reject cancel on resolved market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #7)")]
fn test_reject_cancel_resolved_market() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    t.client.cancel_market(&t.admin, &id);
}

// â”€â”€ 21. Claim as winner â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_claim_winner() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);

    t.client.place_bet(&alice, &id, &true, &100_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &100_0000000_i128);

    let alice_pre_claim = t.xlm.balance(&alice);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    t.client.claim(&alice, &id);

    let payout = t.xlm.balance(&alice) - alice_pre_claim;
    assert_eq!(payout, 196_0000000);

    let stats = t.leaderboard_client.get_stats(&alice);
    assert_eq!(stats.won_bets, 1);
    assert_eq!(t.token_client.balance(&alice), 10_0000000);
}

// â”€â”€ 22. Claim as loser â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_claim_loser() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);

    t.client.place_bet(&alice, &id, &true, &100_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &100_0000000_i128);

    let bob_pre_claim = t.xlm.balance(&bob);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    t.client.claim(&bob, &id);

    assert_eq!(t.xlm.balance(&bob), bob_pre_claim);
    let stats = t.leaderboard_client.get_stats(&bob);
    assert_eq!(stats.lost_bets, 1);
    assert_eq!(t.token_client.balance(&bob), 2_0000000);
}

// â”€â”€ 23. Reject double claim â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #12)")]
fn test_reject_double_claim() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    t.client.claim(&user, &id);
    t.client.claim(&user, &id);
}

// â”€â”€ 24. Reject claim on unresolved market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #9)")]
fn test_reject_claim_unresolved() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    t.client.claim(&user, &id);
}

// â”€â”€ 25. Reject claim on cancelled market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #8)")]
fn test_reject_claim_cancelled() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    t.client.cancel_market(&t.admin, &id);
    t.client.claim(&user, &id);
}

// â”€â”€ 26. Admin withdraw fees â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_withdraw_fees() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);

    let fees_before = t.client.get_accumulated_fees();
    assert!(fees_before > 0);

    let admin_xlm_before = t.xlm.balance(&t.admin);
    let withdrawn = t.client.withdraw_fees(&t.admin, &t.admin);
    assert_eq!(withdrawn, fees_before);
    assert_eq!(t.client.get_accumulated_fees(), 0);
    assert_eq!(t.xlm.balance(&t.admin), admin_xlm_before + fees_before);
}

// â”€â”€ 27. Fee recipient can withdraw â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_fee_recipient_withdraw() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);

    let recipient = Address::generate(&t.env);
    let treasury = Address::generate(&t.env);
    t.client.add_fee_recipient(&t.admin, &recipient);

    let fees = t.client.get_accumulated_fees();
    let treasury_before = t.xlm.balance(&treasury);
    t.client.withdraw_fees(&recipient, &treasury);
    assert_eq!(t.xlm.balance(&treasury), treasury_before + fees);
    assert_eq!(t.client.get_accumulated_fees(), 0);
}

// â”€â”€ 28. Non-authorized cannot withdraw fees â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #18)")]
fn test_reject_withdraw_fees_non_admin() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    let rando = Address::generate(&t.env);
    t.client.withdraw_fees(&rando, &rando);
}

// â”€â”€ 29. Bettor index enumeration â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_bettor_index_enumeration() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    let charlie = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);
    fund_user(&t, &charlie, 200_0000000);

    t.client.place_bet(&alice, &id, &true, &10_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &20_0000000_i128);
    t.client.place_bet(&charlie, &id, &true, &30_0000000_i128);

    let bettors = t.client.get_market_bettors(&id);
    assert_eq!(bettors.len(), 3);
    assert_eq!(bettors.get(0).unwrap(), alice);
    assert_eq!(bettors.get(1).unwrap(), bob);
    assert_eq!(bettors.get(2).unwrap(), charlie);
}

// â”€â”€ 30. Referrer earns 3 bonus points per referred bet â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_referrer_bonus_points_per_bet() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    let referrer = Address::generate(&t.env);
    fund_user(&t, &user, 500_0000000);

    t.referral_client.register_referral(
        &user,
        &String::from_str(&t.env, "Fan"),
        &Some(referrer.clone()),
    );

    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);

    assert_eq!(t.leaderboard_client.get_points(&referrer), 6);
}

// â”€â”€ 31. Spam guard: TooManyBets â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #17)")]
fn test_reject_too_many_bets() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 10_000_0000000);

    for _ in 0..=20u32 {
        t.client.place_bet(&user, &id, &true, &1_0000000_i128);
    }
}

// â”€â”€ 32. Market creation rate limiting â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_market_creation_rate_limit_allows_up_to_max() {
    let t = setup();
    // Should be able to create up to MAX_MARKETS_PER_HOUR (10) in the same window
    for i in 0..10u32 {
        let _ = t.client.create_market(
            &t.admin,
            &String::from_str(&t.env, "Market"),
            &String::from_str(&t.env, "https://x.png"),
            &Category::Crypto,
            &(3600_u64 + i as u64),
        );
    }
    assert_eq!(t.client.get_market_count(), 10);
}

#[test]
#[should_panic(expected = "Error(Contract, #20)")]
fn test_market_creation_rate_limit_exceeded() {
    let t = setup();
    // Create 10 markets (the limit)
    for i in 0..10u32 {
        let _ = t.client.create_market(
            &t.admin,
            &String::from_str(&t.env, "Market"),
            &String::from_str(&t.env, "https://x.png"),
            &Category::Crypto,
            &(3600_u64 + i as u64),
        );
    }
    // 11th should fail
    t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Over limit"),
        &String::from_str(&t.env, "https://x.png"),
        &Category::Sports,
        &7200_u64,
    );
}

#[test]
fn test_market_creation_rate_limit_resets_after_window() {
    let t = setup();
    for i in 0..10u32 {
        let _ = t.client.create_market(
            &t.admin,
            &String::from_str(&t.env, "Market"),
            &String::from_str(&t.env, "https://x.png"),
            &Category::Crypto,
            &(3600_u64 + i as u64),
        );
    }
    // Advance past the 1-hour window
    advance_time(&t.env, 3601);
    // Should be able to create again
    let id = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "New window market"),
        &String::from_str(&t.env, "https://x.png"),
        &Category::Sports,
        &7200_u64,
    );
    assert_eq!(id, 11);
}

// â”€â”€ 33. Double initialization rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #1)")]
fn test_double_init_rejected() {
    let t = setup();
    let tok2 = Address::generate(&t.env);
    let ref2 = Address::generate(&t.env);
    let lb2 = Address::generate(&t.env);
    let xlm2 = Address::generate(&t.env);
    t.client.initialize(&t.admin, &tok2, &ref2, &lb2, &xlm2);
}

// â”€â”€ 34. Resolve before deadline rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #6)")]
fn test_reject_resolve_before_deadline() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    t.client.resolve_market(&t.admin, &id, &true);
}

// â”€â”€ 35. Withdraw fees when zero â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #15)")]
fn test_withdraw_fees_zero() {
    let t = setup();
    t.client.withdraw_fees(&t.admin, &t.admin);
}

// â”€â”€ 36. Claim with no bet â†’ NoBetFound â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #13)")]
fn test_claim_no_bet_found() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 200_0000000);
    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    let stranger = Address::generate(&t.env);
    t.client.claim(&stranger, &id);
}

// â”€â”€ 37. Non-admin create market rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn test_reject_create_market_non_admin() {
    let t = setup();
    let rando = Address::generate(&t.env);
    t.client.create_market(
        &rando,
        &String::from_str(&t.env, "Unauthorized?"),
        &String::from_str(&t.env, "https://x.png"),
        &Category::Other,
        &3600_u64,
    );
}

// â”€â”€ 38. Non-admin cancel rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn test_reject_cancel_market_non_admin() {
    let t = setup();
    let id = create_test_market(&t);
    let rando = Address::generate(&t.env);
    t.client.cancel_market(&rando, &id);
}

// â”€â”€ 39. Market not found â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_market_not_found() {
    let t = setup();
    t.client.get_market(&999);
}

// â”€â”€ 40. Multiple markets with categories â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_create_multiple_markets() {
    let t = setup();
    let id1 = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Market A"),
        &String::from_str(&t.env, "https://a.png"),
        &Category::Crypto,
        &3600_u64,
    );
    let id2 = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Market B"),
        &String::from_str(&t.env, "https://b.png"),
        &Category::Sports,
        &7200_u64,
    );
    assert_eq!(id1, 1);
    assert_eq!(id2, 2);
    assert_eq!(t.client.get_market_count(), 2);
    assert_eq!(t.client.get_market(&id2).category, Category::Sports);
}

// â”€â”€ 41. One-sided markets cannot resolve, regardless of outcome â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_reject_resolve_one_sided_markets_for_both_sides_and_outcomes() {
    let t = setup();
    let scenarios = [(true, true), (true, false), (false, true), (false, false)];
    let mut markets = Vec::new(&t.env);
    for (picked_yes, _) in scenarios {
        let id = create_test_market(&t);
        let bettor = Address::generate(&t.env);
        fund_user(&t, &bettor, 200_0000000);
        t.client.place_bet(&bettor, &id, &picked_yes, &100_0000000_i128);
        markets.push_back(id);
    }
    advance_time(&t.env, 3601);

    for (index, (_, outcome)) in scenarios.iter().enumerate() {
        let result = t.client.try_resolve_market(&t.admin, &markets.get(index as u32).unwrap(), outcome);
        assert!(matches!(result, Err(Ok(MarketError::InsufficientLiquidity))));
    }
}

// â”€â”€ 42. Cancel accumulates fees on multiple bets correctly â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_cancel_fees_zeroed_correctly() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);

    // Two bets accumulate fees
    t.client.place_bet(&alice, &id, &true, &100_0000000_i128); // 2 XLM fee
    t.client.place_bet(&bob, &id, &false, &100_0000000_i128); // 2 XLM fee
    assert_eq!(t.client.get_accumulated_fees(), 4_0000000);

    // Cancel zeroes out those fees
    t.client.cancel_market(&t.admin, &id);
    assert_eq!(t.client.get_accumulated_fees(), 0);

    // Bettors get their gross back
    t.client.cancel_refund(&alice, &id);
    t.client.cancel_refund(&bob, &id);
}

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// 42. COMPREHENSIVE END-TO-END INTEGRATION TEST
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

#[test]
fn test_e2e_full_inter_contract_flow() {
    let t = setup();

    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    let referrer = Address::generate(&t.env);
    fund_user(&t, &alice, 1000_0000000);
    fund_user(&t, &bob, 1000_0000000);

    t.referral_client.register_referral(
        &alice,
        &String::from_str(&t.env, "Alice"),
        &Some(referrer.clone()),
    );
    assert_eq!(t.leaderboard_client.get_points(&alice), 5);
    assert_eq!(t.token_client.balance(&alice), 1_0000000);

    let market_id = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Will ETH flip BTC?"),
        &String::from_str(&t.env, "https://eth.png"),
        &Category::Crypto,
        &3600_u64,
    );
    assert_eq!(market_id, 1);

    // Alice bets YES 100 XLM â€” has referrer
    t.client.place_bet(&alice, &market_id, &true, &100_0000000_i128);
    assert_eq!(t.client.get_accumulated_fees(), 1_5000000);
    assert_eq!(t.xlm.balance(&referrer), 5000000);
    assert_eq!(t.leaderboard_client.get_points(&referrer), 3);
    // total_bets now = won+lost (0 before claim)
    assert_eq!(t.leaderboard_client.get_stats(&alice).total_bets, 0);
    assert_eq!(t.client.get_market(&market_id).total_yes, 98_0000000);
    assert_eq!(t.client.get_bet_gross(&market_id, &alice), 100_0000000);

    // Bob bets NO 200 XLM â€” no referrer
    t.client.place_bet(&bob, &market_id, &false, &200_0000000_i128);
    assert_eq!(t.client.get_accumulated_fees(), 5_5000000);
    // total_bets now = won+lost (0 before claim)
    assert_eq!(t.leaderboard_client.get_stats(&bob).total_bets, 0);
    assert_eq!(t.client.get_market(&market_id).total_no, 196_0000000);

    // Alice increases YES (+50 XLM)
    t.client.place_bet(&alice, &market_id, &true, &50_0000000_i128);
    let alice_bet = t.client.get_bet(&market_id, &alice);
    assert_eq!(alice_bet.amount, 98_0000000 + 49_0000000);
    assert_eq!(t.client.get_bet_gross(&market_id, &alice), 150_0000000);
    assert_eq!(t.client.get_market(&market_id).total_yes, 147_0000000);
    assert_eq!(t.client.get_market(&market_id).bet_count, 2);
    assert_eq!(t.leaderboard_client.get_points(&referrer), 6);

    // Add a resolver and resolve via them
    let resolver = Address::generate(&t.env);
    t.client.add_resolver(&t.admin, &resolver);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&resolver, &market_id, &true);
    assert!(t.client.get_market(&market_id).resolved);

    // Alice claims as winner
    let alice_xlm_before = t.xlm.balance(&alice);
    t.client.claim(&alice, &market_id);
    let alice_payout = t.xlm.balance(&alice) - alice_xlm_before;
    assert_eq!(alice_payout, 343_0000000);
    assert_eq!(t.leaderboard_client.get_points(&alice), 35);
    assert_eq!(t.token_client.balance(&alice), 11_0000000);

    // Bob claims as loser
    let bob_xlm_before = t.xlm.balance(&bob);
    t.client.claim(&bob, &market_id);
    assert_eq!(t.xlm.balance(&bob), bob_xlm_before);
    assert_eq!(t.leaderboard_client.get_points(&bob), 10);
    assert_eq!(t.token_client.balance(&bob), 2_0000000);

    // Fee withdrawal to a treasury address
    let treasury = Address::generate(&t.env);
    let fees_total = t.client.get_accumulated_fees();
    assert!(fees_total > 0);
    let treasury_before = t.xlm.balance(&treasury);
    let withdrawn = t.client.withdraw_fees(&t.admin, &treasury);
    assert_eq!(withdrawn, fees_total);
    assert_eq!(t.client.get_accumulated_fees(), 0);
    assert_eq!(t.xlm.balance(&treasury), treasury_before + fees_total);

    // Create second market, bet, then cancel â€” verify claim-style refund
    let market2 = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Will DOGE hit $1?"),
        &String::from_str(&t.env, "https://doge.png"),
        &Category::Crypto,
        &7200_u64,
    );
    let charlie = Address::generate(&t.env);
    fund_user(&t, &charlie, 500_0000000);
    let charlie_before = t.xlm.balance(&charlie);
    t.client.place_bet(&charlie, &market2, &true, &100_0000000_i128);
    t.client.cancel_market(&t.admin, &market2);
    // AccumulatedFees from market2 should be zeroed
    assert_eq!(t.client.get_accumulated_fees(), 0);
    // Charlie pulls their own refund (gross = 100 XLM)
    let refunded = t.client.cancel_refund(&charlie, &market2);
    assert_eq!(refunded, 100_0000000);
    assert_eq!(t.xlm.balance(&charlie), charlie_before);
}

// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
// OPTIMISTIC ORACLE STATE MACHINE
// â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•

const SUB_BOND: i128 = 100_0000000; // SUBMITTER_BOND
const DIS_BOND: i128 = 200_0000000; // DISPUTER_BOND
const CHALLENGE_WINDOW_SECS: u64 = 86_400;
const COUNCIL_WINDOW_SECS: u64 = 259_200;

struct OracleMarket {
    id: u64,
    yes_bettor: Address,
    no_bettor: Address,
}

/// A market with 100 XLM on each side, already past `end_time` â€” the state
/// every oracle submission starts from. Both sides are funded so resolution
/// never sweeps the pool into fees, keeping bond math easy to assert.
fn expired_market_with_bets(t: &TestSetup) -> OracleMarket {
    let id = create_test_market(t);
    let yes_bettor = Address::generate(&t.env);
    let no_bettor = Address::generate(&t.env);
    fund_user(t, &yes_bettor, 200_0000000);
    fund_user(t, &no_bettor, 200_0000000);
    t.client.place_bet(&yes_bettor, &id, &true, &100_0000000_i128);
    t.client.place_bet(&no_bettor, &id, &false, &100_0000000_i128);
    advance_time(&t.env, 3601);
    OracleMarket { id, yes_bettor, no_bettor }
}

fn funded_user(t: &TestSetup, amount: i128) -> Address {
    let user = Address::generate(&t.env);
    fund_user(t, &user, amount);
    user
}

/// A typed event in the `(contract, topics, data)` shape the test env records.
fn ev<E: Event>(t: &TestSetup, event: &E) -> (Address, Vec<Val>, Val) {
    (t.market_id.clone(), event.topics(&t.env), event.data(&t.env))
}

/// Assert the exact events this contract published during the most recent
/// invocation. Filtering by the market contract drops the SAC/leaderboard/
/// referral events, so what is left is precisely the oracle lifecycle an
/// indexer would consume. `all()` only retains the latest invocation, so call
/// this immediately after the transition being asserted.
fn assert_market_events(t: &TestSetup, expected: Vec<(Address, Vec<Val>, Val)>) {
    assert_eq!(t.env.events().all().filter_by_contract(&t.market_id), expected);
}

// â”€â”€ 43. submit_outcome escrows the bond and opens the challenge window â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_submit_outcome_escrows_bond_and_opens_window() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    let contract_before = t.xlm.balance(&t.market_id);
    let submitted_at = t.env.ledger().timestamp();

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);

    // Bond moved from the submitter into contract escrow
    assert_eq!(t.xlm.balance(&submitter), 0);
    assert_eq!(t.xlm.balance(&t.market_id), contract_before + SUB_BOND);

    let sub = t.client.get_oracle_submission(&m.id);
    assert_eq!(sub.market_id, m.id);
    assert_eq!(sub.submitter, submitter);
    assert!(sub.outcome);
    assert_eq!(sub.bond, SUB_BOND);
    assert_eq!(sub.state, OracleState::Submitted);
    assert_eq!(sub.submitted_at, submitted_at);
    assert_eq!(sub.challenge_deadline, submitted_at + CHALLENGE_WINDOW_SECS);
    assert_eq!(sub.challenger, None);
    assert_eq!(sub.challenger_bond, 0);
    assert_eq!(sub.finalized_at, 0);

    // The market itself is untouched until finalization
    assert!(!t.client.get_market(&m.id).resolved);
}

// â”€â”€ 44. submit_outcome emits oracle:submitted â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_submit_outcome_emits_event() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let submitted_at = t.env.ledger().timestamp();

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);

    assert_market_events(&t, vec![&t.env, ev(&t, &OracleSubmittedEvent {
        market_id: m.id,
        submitter,
        outcome: true,
        bond: SUB_BOND,
        submitted_at,
        challenge_deadline: submitted_at + CHALLENGE_WINDOW_SECS,
    })]);
}

// â”€â”€ 45. Double submission rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #21)")]
fn test_reject_double_submission() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let first = funded_user(&t, SUB_BOND);
    let second = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&first, &m.id, &true, &SUB_BOND);
    t.client.submit_outcome(&second, &m.id, &false, &SUB_BOND);
}

// â”€â”€ 46. Submission rejected before the market expires â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #6)")]
fn test_reject_submit_before_market_expiry() {
    let t = setup();
    let id = create_test_market(&t);
    let submitter = funded_user(&t, SUB_BOND);
    t.client.submit_outcome(&submitter, &id, &true, &SUB_BOND);
}

// â”€â”€ 47. Submission rejected on an already resolved market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #7)")]
fn test_reject_submit_on_resolved_market() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    t.client.resolve_market(&t.admin, &m.id, &true);

    let submitter = funded_user(&t, SUB_BOND);
    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
}

// â”€â”€ 48. Submission rejected on a cancelled market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #8)")]
fn test_reject_submit_on_cancelled_market() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    t.client.cancel_market(&t.admin, &m.id);

    let submitter = funded_user(&t, SUB_BOND);
    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
}

// â”€â”€ 49. Submission below the minimum bond rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #27)")]
fn test_reject_submit_bond_below_minimum() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    t.client.submit_outcome(&submitter, &m.id, &true, &(SUB_BOND - 1));
}

// â”€â”€ 50. Submission on a non-existent market rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #4)")]
fn test_reject_submit_unknown_market() {
    let t = setup();
    let submitter = funded_user(&t, SUB_BOND);
    t.client.submit_outcome(&submitter, &999_u64, &true, &SUB_BOND);
}

// â”€â”€ 51. challenge escrows the larger bond and escalates â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_challenge_escalates_to_council() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    let contract_before = t.xlm.balance(&t.market_id);

    advance_time(&t.env, 600); // still inside the 24h window
    let challenged_at = t.env.ledger().timestamp();
    t.client.challenge(&challenger, &m.id, &DIS_BOND);

    assert_eq!(t.xlm.balance(&challenger), 0);
    assert_eq!(t.xlm.balance(&t.market_id), contract_before + DIS_BOND);

    let sub = t.client.get_oracle_submission(&m.id);
    assert_eq!(sub.state, OracleState::Escalated);
    assert_eq!(sub.challenger, Some(challenger));
    assert_eq!(sub.challenger_bond, DIS_BOND);
    assert_eq!(sub.escalated_at, challenged_at);
    assert_eq!(sub.council_deadline, challenged_at + COUNCIL_WINDOW_SECS);
    // The disputed outcome is unchanged â€” the council decides it
    assert!(sub.outcome);
    assert!(!t.client.get_market(&m.id).resolved);
}

// â”€â”€ 52. challenge emits oracle:challenged and oracle:escalated â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_challenge_emits_challenged_and_escalated_events() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    advance_time(&t.env, 600);
    let challenged_at = t.env.ledger().timestamp();
    t.client.challenge(&challenger, &m.id, &DIS_BOND);

    assert_market_events(&t, vec![&t.env,
        ev(&t, &OracleChallengedEvent {
            market_id: m.id,
            challenger: challenger.clone(),
            outcome: false, // challenger asserts the opposite side
            bond: DIS_BOND,
            submitter: submitter.clone(),
            submitter_bond: SUB_BOND,
            challenged_at,
        }),
        ev(&t, &OracleEscalatedEvent {
            market_id: m.id,
            submitter,
            challenger,
            outcome: true,
            total_bond: SUB_BOND + DIS_BOND,
            escalated_at: challenged_at,
            council_deadline: challenged_at + COUNCIL_WINDOW_SECS,
        }),
    ]);
}

// â”€â”€ 53. Challenge below the disputer minimum rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #27)")]
fn test_reject_challenge_below_disputer_minimum() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &(DIS_BOND - 1));
}

// â”€â”€ 54. Challenge must exceed the submitter's bond, not just the minimum â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #27)")]
fn test_reject_challenge_not_larger_than_submitter_bond() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    // Submitter over-bonds to exactly the disputer minimum
    let submitter = funded_user(&t, DIS_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &DIS_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND); // equal, not larger
}

// â”€â”€ 55. Challenge after the window closes rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #25)")]
fn test_reject_challenge_after_window() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);
}

// â”€â”€ 56. Challenge without a submission rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #22)")]
fn test_reject_challenge_without_submission() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let challenger = funded_user(&t, DIS_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);
}

// â”€â”€ 57. Second challenge on an escalated market rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #23)")]
fn test_reject_double_challenge() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let first = funded_user(&t, DIS_BOND);
    let second = funded_user(&t, DIS_BOND + 1);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&first, &m.id, &DIS_BOND);
    t.client.challenge(&second, &m.id, &(DIS_BOND + 1));
}

// â”€â”€ 58. Happy path: unchallenged submission finalizes and returns the bond â”€â”€â”€

#[test]
fn test_unchallenged_finalize() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    let submitted_at = t.env.ledger().timestamp();
    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    let contract_after_submit = t.xlm.balance(&t.market_id);
    let fees_before = t.client.get_accumulated_fees();

    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    let finalized_at = t.env.ledger().timestamp();
    t.client.finalize_outcome(&m.id); // permissionless

    assert_market_events(&t, vec![&t.env, ev(&t, &OracleFinalizedEvent {
        market_id: m.id,
        outcome: true,
        challenged: false,
        submitter: submitter.clone(),
        challenger: None,
        submitter_payout: SUB_BOND,
        challenger_payout: 0,
        council_fee: 0,
        protocol_credit: 0,
        finalized_at,
    })]);

    // Bond returned in full â€” nothing is skimmed from an unchallenged submission
    assert_eq!(t.xlm.balance(&submitter), SUB_BOND);
    assert_eq!(t.xlm.balance(&t.market_id), contract_after_submit - SUB_BOND);
    assert_eq!(t.client.get_accumulated_fees(), fees_before);

    let market = t.client.get_market(&m.id);
    assert!(market.resolved);
    assert!(market.outcome);

    let sub = t.client.get_oracle_submission(&m.id);
    assert_eq!(sub.state, OracleState::Finalized);
    assert_eq!(sub.challenge_deadline, submitted_at + CHALLENGE_WINDOW_SECS);
    assert_eq!(sub.finalized_at, finalized_at);
}

// â”€â”€ 59. Winner can claim after an oracle finalization â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_claim_after_unchallenged_finalize() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    t.client.finalize_outcome(&m.id);

    let before = t.xlm.balance(&m.yes_bettor);
    t.client.claim(&m.yes_bettor, &m.id);
    // 98 net YES against a 196 pool â†’ the whole pool
    assert_eq!(t.xlm.balance(&m.yes_bettor) - before, 196_0000000);

    t.client.claim(&m.no_bettor, &m.id);
    assert_eq!(t.leaderboard_client.get_stats(&m.no_bettor).lost_bets, 1);
}

// â”€â”€ 60. Finalize before the window closes rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #24)")]
fn test_reject_finalize_before_window_closes() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    advance_time(&t.env, CHALLENGE_WINDOW_SECS - 1);
    t.client.finalize_outcome(&m.id);
}

// â”€â”€ 61. Finalize on an escalated market rejected â€” the council must rule â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #23)")]
fn test_reject_finalize_escalated_market() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);
    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    t.client.finalize_outcome(&m.id);
}

// â”€â”€ 62. Double finalize rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #26)")]
fn test_reject_double_finalize() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    t.client.finalize_outcome(&m.id);
    t.client.finalize_outcome(&m.id);
}

// â”€â”€ 63. Finalize without a submission rejected â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #22)")]
fn test_reject_finalize_without_submission() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    t.client.finalize_outcome(&m.id);
}

// â”€â”€ 64. Council upholds the submission â€” bond math + conservation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_council_member_cannot_repeat_same_side_vote() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);
    t.client.vote_on_challenge(&t.admin, &m.id, &true);

    assert!(t.client.try_vote_on_challenge(&t.admin, &m.id, &true).is_err());
    assert_eq!(t.client.get_council_vote_count(&m.id), 1);
}

#[test]
fn test_council_member_cannot_flip_vote() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);
    t.client.vote_on_challenge(&t.admin, &m.id, &true);

    assert!(t.client.try_vote_on_challenge(&t.admin, &m.id, &false).is_err());
    assert_eq!(t.client.get_council_vote_count(&m.id), 1);
}

#[test]
fn test_council_upholds_submission_bond_math() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);

    let contract_before = t.xlm.balance(&t.market_id);
    let fees_before = t.client.get_accumulated_fees();

    // Doc: submitter gets bond back + half of the disputer bond.
    let expected_submitter_payout = SUB_BOND + DIS_BOND / 2;
    let expected_council_fee = DIS_BOND / 10; // 10% of the loser's bond
    let expected_protocol_credit = DIS_BOND - DIS_BOND / 2;

    advance_time(&t.env, 3600);
    let finalized_at = t.client.get_oracle_submission(&m.id).council_deadline;
    council_ruling(&t, &t.admin, m.id, true); // submitter was right

    assert_market_events(&t, vec![&t.env, ev(&t, &OracleFinalizedEvent {
        market_id: m.id,
        outcome: true,
        challenged: true,
        submitter: submitter.clone(),
        challenger: Some(challenger.clone()),
        submitter_payout: expected_submitter_payout,
        challenger_payout: 0,
        council_fee: expected_council_fee,
        protocol_credit: expected_protocol_credit,
        finalized_at,
    })]);

    assert_eq!(t.xlm.balance(&submitter), expected_submitter_payout);
    assert_eq!(t.xlm.balance(&challenger), 0);

    // Bond conservation: every stroop of escrow is either paid out or credited
    // to the protocol â€” the contract keeps exactly the protocol credit.
    assert_eq!(
        expected_submitter_payout + 0 + expected_protocol_credit,
        SUB_BOND + DIS_BOND,
    );
    assert_eq!(t.xlm.balance(&t.market_id), contract_before - expected_submitter_payout);
    assert_eq!(
        t.client.get_accumulated_fees(),
        fees_before + expected_protocol_credit,
    );

    let market = t.client.get_market(&m.id);
    assert!(market.resolved);
    assert!(market.outcome);
    assert_eq!(t.client.get_oracle_submission(&m.id).state, OracleState::Finalized);
}

// â”€â”€ 65. Council sides with the disputer â€” bond math + conservation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_council_sides_with_disputer_bond_math() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);

    let contract_before = t.xlm.balance(&t.market_id);
    let fees_before = t.client.get_accumulated_fees();

    // Doc: disputer gets both bonds, less a 10% council fee on the loser's bond.
    let expected_council_fee = SUB_BOND / 10;
    let expected_challenger_payout = DIS_BOND + SUB_BOND - expected_council_fee;

    // Council rules NO â€” the challenger was right
    let council = Address::generate(&t.env);
    t.client.add_resolver(&t.admin, &council);
    let finalized_at = t.client.get_oracle_submission(&m.id).council_deadline;
    council_ruling(&t, &council, m.id, false);

    assert_market_events(&t, vec![&t.env, ev(&t, &OracleFinalizedEvent {
        market_id: m.id,
        outcome: false,
        challenged: true,
        submitter: submitter.clone(),
        challenger: Some(challenger.clone()),
        submitter_payout: 0,
        challenger_payout: expected_challenger_payout,
        council_fee: expected_council_fee,
        protocol_credit: expected_council_fee,
        finalized_at,
    })]);

    assert_eq!(t.xlm.balance(&submitter), 0);
    assert_eq!(t.xlm.balance(&challenger), expected_challenger_payout);

    assert_eq!(
        expected_challenger_payout + expected_council_fee,
        SUB_BOND + DIS_BOND,
    );
    assert_eq!(t.xlm.balance(&t.market_id), contract_before - expected_challenger_payout);
    assert_eq!(t.client.get_accumulated_fees(), fees_before + expected_council_fee);

    let market = t.client.get_market(&m.id);
    assert!(market.resolved);
    assert!(!market.outcome);
    assert_eq!(t.client.get_oracle_submission(&m.id).state, OracleState::Finalized);
}

// â”€â”€ 66. Non-resolver cannot rule on an escalated market â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #16)")]
fn test_reject_resolve_challenge_non_resolver() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);

    let rando = Address::generate(&t.env);
    t.client.resolve_challenge(&rando, &m.id, &false);
}

// â”€â”€ 67. Council cannot rule on a market that was never challenged â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #26)")]
fn test_reject_resolve_challenge_when_not_escalated() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    council_ruling(&t, &t.admin, m.id, true);
}

// â”€â”€ 68. Council cannot rule twice â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #26)")]
fn test_reject_double_council_ruling() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);
    council_ruling(&t, &t.admin, m.id, true);
    council_ruling(&t, &t.admin, m.id, false);
}

// â”€â”€ 69. Out-of-band resolution still releases an unchallenged bond â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_finalize_releases_bond_when_market_resolved_out_of_band() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&submitter, &m.id, &false, &SUB_BOND);
    // Admin force-resolves the other way while the window is open
    t.client.resolve_market(&t.admin, &m.id, &true);

    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    t.client.finalize_outcome(&m.id);

    // The bond is never stranded, and the admin's outcome stands
    assert_eq!(t.xlm.balance(&submitter), SUB_BOND);
    assert!(t.client.get_market(&m.id).outcome);
    assert_eq!(t.client.get_oracle_submission(&m.id).state, OracleState::Finalized);
}

// â”€â”€ 70. Submissions are per-market and independent â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_submissions_are_isolated_per_market() {
    let t = setup();
    let m1 = expired_market_with_bets(&t);
    let m2 = expired_market_with_bets(&t);
    let s1 = funded_user(&t, SUB_BOND);
    let s2 = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&s1, &m1.id, &true, &SUB_BOND);
    t.client.submit_outcome(&s2, &m2.id, &false, &SUB_BOND);

    assert!(t.client.get_oracle_submission(&m1.id).outcome);
    assert!(!t.client.get_oracle_submission(&m2.id).outcome);

    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    t.client.finalize_outcome(&m1.id);

    assert!(t.client.get_market(&m1.id).resolved);
    assert!(!t.client.get_market(&m2.id).resolved);
    assert_eq!(t.client.get_oracle_submission(&m2.id).state, OracleState::Submitted);
}

// â”€â”€ 71. Reading a submission that does not exist â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #22)")]
fn test_get_oracle_submission_not_found() {
    let t = setup();
    t.client.get_oracle_submission(&1_u64);
}

// â”€â”€ 72. A cancelled market still settles escalated bonds â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_council_settles_bonds_on_cancelled_market() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);
    t.client.cancel_market(&t.admin, &m.id);

    // The ruling still runs so the bonds are never stranded in escrow â€¦
    council_ruling(&t, &t.admin, m.id, false);
    assert_eq!(t.xlm.balance(&challenger), DIS_BOND + SUB_BOND - SUB_BOND / 10);
    assert_eq!(t.client.get_oracle_submission(&m.id).state, OracleState::Finalized);

    // â€¦ but a cancelled market is not resolved by the council
    let market = t.client.get_market(&m.id);
    assert!(market.cancelled);
    assert!(!market.resolved);
}

// â”€â”€ 73. Bonds are released when a market is cancelled mid-window â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_finalize_releases_bond_on_cancelled_market() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.cancel_market(&t.admin, &m.id);

    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    t.client.finalize_outcome(&m.id);

    assert_eq!(t.xlm.balance(&submitter), SUB_BOND);
    let market = t.client.get_market(&m.id);
    assert!(market.cancelled);
    assert!(!market.resolved);
}

// â”€â”€ 74. Bond settlement arithmetic: escrow always nets to zero (submitter wins)

#[test]
fn test_bond_arithmetic_submitter_wins_nets_to_zero() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, 100_0000000);
    let challenger = funded_user(&t, 250_0000000);

    t.client.submit_outcome(&submitter, &m.id, &true, &100_0000000);
    t.client.challenge(&challenger, &m.id, &250_0000000);

    let fees_before = t.client.get_accumulated_fees();
    council_ruling(&t, &t.admin, m.id, true);
    let fees_after = t.client.get_accumulated_fees();

    let submitter_payout = t.xlm.balance(&submitter);
    let challenger_payout = t.xlm.balance(&challenger);
    let protocol_credit = fees_after - fees_before;

    // Escrow nets to zero: submitter gets their bond + half of challenger bond
    // Remainder goes to protocol fees (including 10% council fee)
    assert_eq!(
        submitter_payout + challenger_payout + protocol_credit,
        100_0000000 + 250_0000000
    );
}

// â”€â”€ 75. Bond settlement arithmetic: escrow always nets to zero (disputer wins)

#[test]
fn test_bond_arithmetic_disputer_wins_nets_to_zero() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, 150_0000000);
    let challenger = funded_user(&t, 300_0000000);

    t.client.submit_outcome(&submitter, &m.id, &false, &150_0000000);
    t.client.challenge(&challenger, &m.id, &300_0000000);

    let fees_before = t.client.get_accumulated_fees();
    council_ruling(&t, &t.admin, m.id, true);
    let fees_after = t.client.get_accumulated_fees();

    let submitter_payout = t.xlm.balance(&submitter);
    let challenger_payout = t.xlm.balance(&challenger);
    let protocol_credit = fees_after - fees_before;

    // Escrow nets to zero: disputer gets both bonds minus 10% council fee on loser bond
    assert_eq!(
        submitter_payout + challenger_payout + protocol_credit,
        150_0000000 + 300_0000000
    );
}

// â”€â”€ 76. Bond settlement: boundary case with minimal bonds

#[test]
fn test_bond_arithmetic_minimal_bonds() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, 100_0000000);
    let challenger = funded_user(&t, 200_0000000);

    t.client.submit_outcome(&submitter, &m.id, &true, &100_0000000);
    t.client.challenge(&challenger, &m.id, &200_0000000);

    let fees_before = t.client.get_accumulated_fees();
    council_ruling(&t, &t.admin, m.id, true);
    let fees_after = t.client.get_accumulated_fees();

    let submitter_payout = t.xlm.balance(&submitter);
    let challenger_payout = t.xlm.balance(&challenger);
    let protocol_credit = fees_after - fees_before;

    assert_eq!(
        submitter_payout + challenger_payout + protocol_credit,
        100_0000000 + 200_0000000
    );
}

// â”€â”€ 77. Bond settlement: boundary case with large bonds

#[test]
fn test_bond_arithmetic_large_bonds() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, 10_000_0000000);
    let challenger = funded_user(&t, 25_000_0000000);

    t.client.submit_outcome(&submitter, &m.id, &false, &10_000_0000000);
    t.client.challenge(&challenger, &m.id, &25_000_0000000);

    let fees_before = t.client.get_accumulated_fees();
    council_ruling(&t, &t.admin, m.id, false);
    let fees_after = t.client.get_accumulated_fees();

    let submitter_payout = t.xlm.balance(&submitter);
    let challenger_payout = t.xlm.balance(&challenger);
    let protocol_credit = fees_after - fees_before;

    assert_eq!(
        submitter_payout + challenger_payout + protocol_credit,
        10_000_0000000 + 25_000_0000000
    );
}

// â”€â”€ 78. Bond settlement: bonds differing by one stroops

#[test]
fn test_bond_arithmetic_unit_difference() {
    let t = setup();
    t.client.set_bond_minimums(&t.admin, &100_0000000, &100_0000001);
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, 100_0000000);
    let challenger = funded_user(&t, 100_0000001);

    t.client.submit_outcome(&submitter, &m.id, &true, &100_0000000);
    t.client.challenge(&challenger, &m.id, &100_0000001);

    let fees_before = t.client.get_accumulated_fees();
    council_ruling(&t, &t.admin, m.id, true);
    let fees_after = t.client.get_accumulated_fees();

    let submitter_payout = t.xlm.balance(&submitter);
    let challenger_payout = t.xlm.balance(&challenger);
    let protocol_credit = fees_after - fees_before;

    assert_eq!(
        submitter_payout + challenger_payout + protocol_credit,
        100_0000000 + 100_0000001
    );
}

// â”€â”€ 79. Council fee calculation is consistent and documented

#[test]
fn test_council_fee_calculation_is_10_percent() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, 1_000_0000000);
    let challenger = funded_user(&t, 2_000_0000000);

    t.client.submit_outcome(&submitter, &m.id, &true, &1_000_0000000);
    t.client.challenge(&challenger, &m.id, &2_000_0000000);

    let fees_before = t.client.get_accumulated_fees();
    council_ruling(&t, &t.admin, m.id, false);

    let fees = t.client.get_accumulated_fees() - fees_before;
    // Council fee on loser (submitter) bond: 10% of 1_000_0000000 = 100_0000000
    assert_eq!(fees, 100_0000000);
}

// â”€â”€ 80. Concurrent operations: submission and challenge in same ledger

#[test]
fn test_concurrent_submission_and_challenge_same_ledger() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    // Both submit in the "same" logical moment (no time advance)
    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);

    let submission = t.client.get_oracle_submission(&m.id);
    assert_eq!(submission.state, OracleState::Escalated);
    assert_eq!(submission.challenger, Some(challenger.clone()));

    // Market should escalate correctly
    council_ruling(&t, &t.admin, m.id, true);
    assert_eq!(t.xlm.balance(&submitter), SUB_BOND + DIS_BOND / 2);
}

// â”€â”€ 81. Concurrent operations: submission then immediate challenge

#[test]
fn test_concurrent_submission_then_immediate_challenge() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    advance_time(&t.env, 1); // minimal time advance
    t.client.challenge(&challenger, &m.id, &DIS_BOND);

    let submission = t.client.get_oracle_submission(&m.id);
    assert_eq!(submission.state, OracleState::Escalated);
}

// â”€â”€ 82. Concurrent operations: market cancellation during submission window

#[test]
fn test_market_cancellation_during_submission_window() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    advance_time(&t.env, 1);
    t.client.cancel_market(&t.admin, &m.id);

    let submission = t.client.get_oracle_submission(&m.id);
    assert_eq!(submission.state, OracleState::Submitted);

    // Bonds must still be released
    advance_time(&t.env, CHALLENGE_WINDOW_SECS);
    t.client.finalize_outcome(&m.id);
    assert_eq!(t.xlm.balance(&submitter), SUB_BOND);
}

// â”€â”€ 83. Concurrent operations: market resolution during escalation

#[test]
fn test_market_force_resolution_during_escalation() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    let challenger = funded_user(&t, DIS_BOND);

    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &m.id, &DIS_BOND);

    // Admin force-resolves out-of-band during escalation
    t.client.resolve_market(&t.admin, &m.id, &false);

    // Council can still settle bonds (market remains unresolved in oracle storage)
    council_ruling(&t, &t.admin, m.id, true);

    // Market state is not updated by oracle (already resolved)
    assert_eq!(t.client.get_market(&m.id).outcome, false);

    // But bonds are still properly distributed
    let challenger_payout = t.xlm.balance(&challenger);
    assert!(challenger_payout == 0); // disputer loses
}

#[test]
fn test_cancel_unsubmitted_market_success() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);

    t.client.place_bet(&alice, &id, &true, &100_0000000);
    t.client.place_bet(&bob, &id, &false, &50_0000000);

    let market = t.client.get_market(&id);
    let expiry = market.end_time;

    t.env.ledger().set(LedgerInfo {
        timestamp: expiry + 604_800 + 1,
        protocol_version: 26,
        sequence_number: t.env.ledger().sequence() + 1,
        network_id: [0; 32],
        base_reserve: 100,
        min_temp_entry_ttl: 16,
        min_persistent_entry_ttl: 2592000,
        max_entry_ttl: 6_312_000,
    });

    t.client.cancel_unsubmitted_market(&id);

    let cancelled_market = t.client.get_market(&id);
    assert!(cancelled_market.cancelled);

    let alice_before = t.xlm.balance(&alice);
    let bob_before = t.xlm.balance(&bob);

    let alice_refund = t.client.cancel_refund(&alice, &id);
    assert_eq!(alice_refund, 100_0000000);

    let bob_refund = t.client.cancel_refund(&bob, &id);
    assert_eq!(bob_refund, 50_0000000);
}

#[test]
#[should_panic(expected = "Error(Contract, #6)")]
fn test_cancel_unsubmitted_market_rejected_before_expiry() {
    let t = setup();
    let id = create_test_market(&t);

    let market = t.client.get_market(&id);
    let expiry = market.end_time;

    t.env.ledger().set(LedgerInfo {
        timestamp: expiry - 1,
        protocol_version: 26,
        sequence_number: t.env.ledger().sequence() + 1,
        network_id: [0; 32],
        base_reserve: 100,
        min_temp_entry_ttl: 16,
        min_persistent_entry_ttl: 2592000,
        max_entry_ttl: 6_312_000,
    });

    t.client.cancel_unsubmitted_market(&id);
}

#[test]
#[should_panic(expected = "Error(Contract, #21)")]
fn test_cancel_unsubmitted_market_rejected_with_submission() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let submitter = Address::generate(&t.env);
    fund_user(&t, &submitter, 500_0000000);

    let market = t.client.get_market(&id);
    let expiry = market.end_time;

    t.env.ledger().set(LedgerInfo {
        timestamp: expiry + 1,
        protocol_version: 26,
        sequence_number: t.env.ledger().sequence() + 1,
        network_id: [0; 32],
        base_reserve: 100,
        min_temp_entry_ttl: 16,
        min_persistent_entry_ttl: 2592000,
        max_entry_ttl: 6_312_000,
    });

    t.client.submit_outcome(&submitter, &id, &true, &100_0000000);

    t.env.ledger().set(LedgerInfo {
        timestamp: expiry + 604_800 + 1,
        protocol_version: 26,
        sequence_number: t.env.ledger().sequence() + 1,
        network_id: [0; 32],
        base_reserve: 100,
        min_temp_entry_ttl: 16,
        min_persistent_entry_ttl: 2592000,
        max_entry_ttl: 6_312_000,
    });

    t.client.cancel_unsubmitted_market(&id);
}

#[test]
#[should_panic(expected = "Error(Contract, #24)")]
fn test_cancel_unsubmitted_market_rejected_before_deadline() {
    let t = setup();
    let id = create_test_market(&t);

    let market = t.client.get_market(&id);
    let expiry = market.end_time;

    t.env.ledger().set(LedgerInfo {
        timestamp: expiry + 604_800 - 1,
        protocol_version: 26,
        sequence_number: t.env.ledger().sequence() + 1,
        network_id: [0; 32],
        base_reserve: 100,
        min_temp_entry_ttl: 16,
        min_persistent_entry_ttl: 2592000,
        max_entry_ttl: 6_312_000,
    });

    t.client.cancel_unsubmitted_market(&id);
}

// Settlement fixtures must satisfy the current council vote and deadline requirements.
fn council_ruling(t: &TestSetup, caller: &Address, market_id: u64, outcome: bool) {
    let submission = t.client.get_oracle_submission(&market_id);
    if submission.state == OracleState::Escalated {
        t.client.vote_on_challenge(caller, &market_id, &outcome);
        let now = t.env.ledger().timestamp();
        if now < submission.council_deadline {
            advance_time(&t.env, submission.council_deadline - now);
        }
    }
    t.client.resolve_challenge(caller, &market_id, &outcome);
}

// â”€â”€ Pause, paged bettors, version and migration (#786, #788, #790, #791) â”€â”€â”€â”€â”€â”€

#[test]
fn test_pause_blocks_bets_and_market_creation() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);

    t.client.set_paused(&t.admin, &true);
    assert!(t.client.is_paused());
    assert!(t.client.try_place_bet(&alice, &id, &true, &10_0000000_i128).is_err());
    assert!(t.client.try_create_market(
        &t.admin,
        &String::from_str(&t.env, "Paused?"),
        &String::from_str(&t.env, ""),
        &Category::Crypto,
        &3600,
    ).is_err());

    t.client.set_paused(&t.admin, &false);
    t.client.place_bet(&alice, &id, &true, &10_0000000_i128);
}

#[test]
fn test_set_paused_requires_admin() {
    let t = setup();
    let rando = Address::generate(&t.env);
    assert!(t.client.try_set_paused(&rando, &true).is_err());
    assert!(!t.client.is_paused());
}

#[test]
fn test_bettors_page_is_bounded_and_ordered() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    let charlie = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);
    fund_user(&t, &charlie, 200_0000000);
    t.client.place_bet(&alice, &id, &true, &10_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &20_0000000_i128);
    t.client.place_bet(&charlie, &id, &true, &30_0000000_i128);

    let page = t.client.get_market_bettors_page(&id, &0, &2);
    assert_eq!(page.len(), 2);
    assert_eq!(page.get(0).unwrap(), alice);
    assert_eq!(page.get(1).unwrap(), bob);

    let tail = t.client.get_market_bettors_page(&id, &2, &10);
    assert_eq!(tail.len(), 1);
    assert_eq!(tail.get(0).unwrap(), charlie);

    assert_eq!(t.client.get_market_bettors_page(&id, &5, &10).len(), 0);
}

#[test]
fn test_version_and_schema_version() {
    let t = setup();
    assert_eq!(t.client.version(), String::from_str(&t.env, env!("CARGO_PKG_VERSION")));
    assert_eq!(t.client.schema_version(), 1);
}

#[test]
fn test_migrate_is_admin_only_and_idempotent() {
    let t = setup();
    let rando = Address::generate(&t.env);
    assert!(t.client.try_migrate(&rando).is_err());
    assert_eq!(t.client.migrate(&t.admin), 1);
    assert_eq!(t.client.migrate(&t.admin), 1);
    assert_eq!(t.client.schema_version(), 1);
}

// â”€â”€ Market bounds, admin rotation (#789, #792, #793) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
#[should_panic(expected = "Error(Contract, #28)")] // InvalidQuestion
fn test_reject_question_too_long() {
    let t = setup();
    let long = String::from_bytes(&t.env, &[b'q'; 201]);
    t.client.create_market(&t.admin, &long, &String::from_str(&t.env, "https://x.png"), &Category::Other, &3600_u64);
}

#[test]
#[should_panic(expected = "Error(Contract, #28)")] // InvalidQuestion
fn test_reject_empty_question() {
    let t = setup();
    t.client.create_market(&t.admin, &String::from_str(&t.env, ""), &String::from_str(&t.env, "https://x.png"), &Category::Other, &3600_u64);
}

#[test]
#[should_panic(expected = "Error(Contract, #29)")] // InvalidDuration
fn test_reject_duration_below_minimum() {
    let t = setup();
    create_test_market_with_duration(&t, 3599);
}

#[test]
#[should_panic(expected = "Error(Contract, #29)")] // InvalidDuration
fn test_reject_duration_beyond_horizon() {
    let t = setup();
    create_test_market_with_duration(&t, 31_536_001);
}

fn create_test_market_with_duration(t: &TestSetup, duration: u64) -> u64 {
    t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Duration check?"),
        &String::from_str(&t.env, "https://x.png"),
        &Category::Other,
        &duration,
    )
}

#[test]
fn test_two_step_admin_transfer() {
    let t = setup();
    let next = Address::generate(&t.env);
    t.client.propose_admin(&t.admin, &next);
    t.client.accept_admin(&next);
    // The nominee is now admin and can create markets
    t.client.create_market(&next, &String::from_str(&t.env, "Owned by new admin"), &String::from_str(&t.env, "https://x.png"), &Category::Other, &3600_u64);
}

#[test]
#[should_panic(expected = "Error(Contract, #31)")] // NoPendingAdmin
fn test_accept_admin_without_proposal_rejected() {
    let t = setup();
    let rando = Address::generate(&t.env);
    t.client.accept_admin(&rando);
}

#[test]
#[should_panic(expected = "Error(Contract, #3)")] // NotAdmin
fn test_propose_admin_by_non_admin_rejected() {
    let t = setup();
    let rando = Address::generate(&t.env);
    let next = Address::generate(&t.env);
    t.client.propose_admin(&rando, &next);
}

#[test]
fn test_category_registry_admin_management() {
    let t = setup();
    // Default categories allowed
    assert!(t.client.is_category_allowed(&Category::Crypto));

    // Admin can remove a category
    t.client.remove_category(&t.admin, &Category::Crypto);
    assert!(!t.client.is_category_allowed(&Category::Crypto));

    // Creating market with removed category fails
    let res = t.client.try_create_market(
        &t.admin,
        &String::from_str(&t.env, "Will ETH flip BTC?"),
        &String::from_str(&t.env, "https://x.png"),
        &Category::Crypto,
        &3600_u64,
    );
    assert_eq!(res, Err(Ok(MarketError::InvalidCategory)));

    // Admin can re-add category
    t.client.add_category(&t.admin, &Category::Crypto);
    assert!(t.client.is_category_allowed(&Category::Crypto));

    // Creating market succeeds now
    let market_id = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Will ETH flip BTC?"),
        &String::from_str(&t.env, "https://x.png"),
        &Category::Crypto,
        &3600_u64,
    );
    assert_eq!(market_id, 1);
}

#[test]
#[should_panic(expected = "Error(Contract, #3)")] // NotAdmin
fn test_category_registry_non_admin_rejected() {
    let t = setup();
    let rando = Address::generate(&t.env);
    t.client.remove_category(&rando, &Category::Crypto);
}

// â”€â”€ Referral cache refresh, uninitialized reads, rate window (#772, #779, #780) â”€â”€

fn cached_has_referrer(t: &TestSetup, user: &Address) -> Option<bool> {
    t.env.as_contract(&t.market_id, || {
        t.env
            .storage()
            .persistent()
            .get(&DataKey::HasReferrer(user.clone()))
    })
}

#[test]
fn test_referrer_registered_after_first_bet_earns_fees() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    let referrer = Address::generate(&t.env);
    fund_user(&t, &user, 500_0000000);

    // First bet before registering: full 2% goes to the platform, `false` is cached.
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    assert_eq!(t.client.get_accumulated_fees(), 2_0000000);
    assert_eq!(cached_has_referrer(&t, &user), Some(false));

    t.referral_client.register_referral(
        &user,
        &String::from_str(&t.env, "Late"),
        &Some(referrer.clone()),
    );

    // The stale `false` is refreshed: the referrer now earns the 0.5% share.
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    assert_eq!(t.client.get_accumulated_fees(), 2_0000000 + 1_5000000);
    assert_eq!(t.xlm.balance(&referrer), 5000000);
    assert_eq!(t.leaderboard_client.get_points(&referrer), 3);
    assert_eq!(cached_has_referrer(&t, &user), Some(true));
}

#[test]
fn test_cached_no_referrer_still_routes_fee_to_platform() {
    let t = setup();
    let id = create_test_market(&t);
    let user = Address::generate(&t.env);
    fund_user(&t, &user, 500_0000000);

    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    // Registering without a referrer keeps the cached `false` correct.
    t.referral_client
        .register_referral(&user, &String::from_str(&t.env, "Solo"), &None);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);

    assert_eq!(t.client.get_accumulated_fees(), 4_0000000);
    assert_eq!(t.xlm.balance(&t.referral_id), 0);
    assert_eq!(cached_has_referrer(&t, &user), Some(false));
    check_invariant(&t);
}

#[test]
fn test_get_config_before_initialize_returns_not_initialized() {
    let env = Env::default();
    let contract_id = env.register(PredictionMarketContract, ());
    let client = PredictionMarketContractClient::new(&env, &contract_id);

    assert_eq!(
        client.try_get_config(),
        Err(Ok(MarketError::NotInitialized))
    );
}

#[test]
fn test_get_config_after_initialize_returns_addresses() {
    let t = setup();
    let cfg = t.client.get_config();
    assert_eq!(cfg.token, t.token_id);
    assert_eq!(cfg.referral, t.referral_id);
    assert_eq!(cfg.leaderboard, t.leaderboard_id);
    assert_eq!(cfg.xlm_sac, t.xlm_sac_id);
}

#[test]
fn test_rate_limiter_window_ahead_of_now_does_not_trap() {
    let t = setup();
    let future_ws = t.env.ledger().timestamp() + 10_000;
    t.env.as_contract(&t.market_id, || {
        t.env
            .storage()
            .instance()
            .set(&DataKey::RateWindow, &(future_ws, 0_u32));
    });

    // Previously `now - ws` underflowed and trapped; now it counts against that window.
    assert_eq!(create_test_market(&t), 1);
    let window: (u64, u32) = t.env.as_contract(&t.market_id, || {
        t.env
            .storage()
            .instance()
            .get(&DataKey::RateWindow)
            .unwrap()
    });
    assert_eq!(window, (future_ws, 1));
}
// â”€â”€ #805: bets reach the leaderboard exactly once â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// `place_bet` deliberately does not call `record_bet` (a no-op kept for ABI
// compatibility): a bet is counted when it settles, by the single `reward` call
// made from `claim`. These tests pin that contract boundary.

/// `[total, won, lost]` bets as the leaderboard reports them.
fn bet_stats(t: &TestSetup, user: &Address) -> [u32; 3] {
    let s = t.leaderboard_client.get_stats(user);
    [s.total_bets, s.won_bets, s.lost_bets]
}

/// Events the leaderboard emitted during the most recent top-level call.
fn leaderboard_event_count(t: &TestSetup) -> usize {
    t.env
        .events()
        .all()
        .filter_by_contract(&t.leaderboard_id)
        .events()
        .len()
}

/// Alice on YES and Bob on NO with equal stakes; the caller resolves the market.
fn market_with_two_bets(t: &TestSetup, alice: &Address, bob: &Address) -> u64 {
    let id = create_test_market(t);
    for (user, side) in [(alice, true), (bob, false)] {
        fund_user(t, user, 100_0000000);
        t.client.place_bet(user, &id, &side, &100_0000000_i128);
        assert_eq!(
            leaderboard_event_count(t),
            0,
            "placing a bet must not touch the leaderboard"
        );
    }
    id
}

#[test]
fn test_leaderboard_counts_each_bet_once_on_settlement() {
    let t = setup();
    let (alice, bob) = (Address::generate(&t.env), Address::generate(&t.env));
    let id = market_with_two_bets(&t, &alice, &bob);
    assert_eq!(bet_stats(&t, &alice), [0, 0, 0]);
    assert_eq!(bet_stats(&t, &bob), [0, 0, 0]);

    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);

    t.client.claim(&alice, &id);
    assert_eq!(leaderboard_event_count(&t), 1);
    assert_eq!(bet_stats(&t, &alice), [1, 1, 0]);
    assert_eq!(
        bet_stats(&t, &bob),
        [0, 0, 0],
        "another user's claim must not count"
    );

    t.client.claim(&bob, &id);
    assert_eq!(leaderboard_event_count(&t), 1);
    assert_eq!(bet_stats(&t, &bob), [1, 0, 1]);
}

#[test]
fn test_leaderboard_ignores_rejected_repeat_claim() {
    let t = setup();
    let (alice, bob) = (Address::generate(&t.env), Address::generate(&t.env));
    let id = market_with_two_bets(&t, &alice, &bob);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    t.client.claim(&alice, &id);
    let before = t.leaderboard_client.get_stats(&alice);

    assert_eq!(
        t.client.try_claim(&alice, &id),
        Err(Ok(MarketError::AlreadyClaimed))
    );
    assert_eq!(t.leaderboard_client.get_stats(&alice), before);
}

#[test]
fn test_leaderboard_counts_increased_position_as_one_bet() {
    let t = setup();
    let (alice, bob) = (Address::generate(&t.env), Address::generate(&t.env));
    let id = market_with_two_bets(&t, &alice, &bob);
    fund_user(&t, &alice, 100_0000000);
    t.client.place_bet(&alice, &id, &true, &100_0000000_i128);

    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    t.client.claim(&alice, &id);
    assert_eq!(bet_stats(&t, &alice), [1, 1, 0]);
}

#[test]
fn test_leaderboard_counts_bets_per_market() {
    let t = setup();
    let (alice, bob) = (Address::generate(&t.env), Address::generate(&t.env));
    let first = market_with_two_bets(&t, &alice, &bob);
    let second = market_with_two_bets(&t, &alice, &bob);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &first, &true);
    t.client.resolve_market(&t.admin, &second, &false);

    t.client.claim(&alice, &first);
    assert_eq!(bet_stats(&t, &alice), [1, 1, 0]);
    t.client.claim(&alice, &second);
    assert_eq!(bet_stats(&t, &alice), [2, 1, 1]);
}

#[test]
fn test_leaderboard_record_bet_from_market_does_not_double_count() {
    let t = setup();
    let (alice, bob) = (Address::generate(&t.env), Address::generate(&t.env));
    let id = market_with_two_bets(&t, &alice, &bob);

    // A legacy caller still invoking record_bet must not add to the settled count.
    t.leaderboard_client.record_bet(&t.market_id, &alice);
    assert_eq!(bet_stats(&t, &alice), [0, 0, 0]);

    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);
    t.client.claim(&alice, &id);
    assert_eq!(bet_stats(&t, &alice), [1, 1, 0]);
}

// â”€â”€ #804: a capped referrer's fee stays with the platform â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_capped_referral_fee_accrues_to_platform() {
    let t = setup();
    let id = create_test_market(&t);
    let (user, referrer) = (Address::generate(&t.env), Address::generate(&t.env));
    fund_user(&t, &user, 400_0000000);
    t.referral_client.register_referral(
        &user,
        &String::from_str(&t.env, "Bettor"),
        &Some(referrer.clone()),
    );
    // Room for exactly one 0.5 XLM referral fee.
    t.referral_client.set_earnings_cap(&t.admin, &5_000_000);
    let bet = || t.client.place_bet(&user, &id, &true, &100_0000000_i128);

    bet();
    assert_eq!(t.client.get_accumulated_fees(), 15_000_000);

    // Capped: the platform books the full 2%. The second capped bet takes the
    // cached "no referrer" path in place_bet.
    bet();
    assert_eq!(t.client.get_accumulated_fees(), 35_000_000);
    bet();
    assert_eq!(t.client.get_accumulated_fees(), 55_000_000);
    assert_eq!(t.xlm.balance(&referrer), 5_000_000);

    // Raising the cap resumes payouts despite that cached value.
    t.referral_client.set_earnings_cap(&t.admin, &10_000_000);
    bet();
    assert_eq!(t.client.get_accumulated_fees(), 70_000_000);
    assert_eq!(t.xlm.balance(&referrer), 10_000_000);
    assert_eq!(t.xlm.balance(&t.referral_id), 0);
}

// â”€â”€ #1157: category removal guarded by open-market usage â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_remove_category_blocked_while_open_markets_use_it() {
    let t = setup();
    let id = create_test_market(&t); // Crypto category, still open

    assert_eq!(
        t.client.try_remove_category(&t.admin, &Category::Crypto),
        Err(Ok(MarketError::CategoryInUse))
    );
    // Registry and allow-list keep the category while the market is open.
    assert!(t.client.is_category_allowed(&Category::Crypto));

    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);

    // Once no open market references it, removal succeeds.
    assert_eq!(
        t.client.try_remove_category(&t.admin, &Category::Crypto),
        Ok(Ok(()))
    );
    assert!(!t.client.is_category_allowed(&Category::Crypto));
    assert!(
        t.client.try_create_market(
            &t.admin,
            &String::from_str(&t.env, "Blocked?"),
            &String::from_str(&t.env, ""),
            &Category::Crypto,
            &3600_u64,
        ).is_err()
    );
}

#[test]
fn test_remove_category_allows_unused_category() {
    let t = setup();
    // No market was ever created with Entertainment in this env.
    assert_eq!(
        t.client.try_remove_category(&t.admin, &Category::Entertainment),
        Ok(Ok(()))
    );
    assert!(!t.client.is_category_allowed(&Category::Entertainment));
}

// â”€â”€ #1158: resolver activity timestamps â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[test]
fn test_resolver_last_active_updates_on_resolve_and_submit() {
    let t = setup();
    let resolve_target = create_test_market(&t);
    seed_both_sides(&t, resolve_target);
    let submit_target = create_test_market(&t);
    seed_both_sides(&t, submit_target);

    let resolver = Address::generate(&t.env);
    t.client.add_resolver(&t.admin, &resolver);
    assert_eq!(t.client.get_resolver_last_active(&resolver), None);

    advance_time(&t.env, 3601);
    let resolve_now = t.env.ledger().timestamp();
    t.client.resolve_market(&resolver, &resolve_target, &true);
    assert_eq!(t.client.get_resolver_last_active(&resolver), Some(resolve_now));

    let submitter = Address::generate(&t.env);
    fund_user(&t, &submitter, 500_0000000);
    advance_time(&t.env, 10);
    let submit_now = t.env.ledger().timestamp();
    t.client.submit_outcome(&submitter, &submit_target, &true, &SUB_BOND);
    assert_eq!(t.client.get_resolver_last_active(&submitter), Some(submit_now));
}

// â”€â”€ #1160: council quorum before resolve_challenge â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

fn escalate_for_quorum(t: &TestSetup) -> u64 {
    let id = create_test_market(t);
    seed_both_sides(t, id);
    let submitter = Address::generate(&t.env);
    let challenger = Address::generate(&t.env);
    fund_user(t, &submitter, 500_0000000);
    fund_user(t, &challenger, 500_0000000);
    advance_time(&t.env, 3601);
    t.client.submit_outcome(&submitter, &id, &true, &SUB_BOND);
    t.client.challenge(&challenger, &id, &DIS_BOND);
    id
}

#[test]
fn test_resolve_challenge_rejects_below_configured_quorum() {
    let t = setup();
    let id = escalate_for_quorum(&t);

    t.client.set_council_quorum(&t.admin, &3);
    assert_eq!(t.client.get_council_quorum(), 3);

    let voter_a = Address::generate(&t.env);
    let voter_b = Address::generate(&t.env);
    t.client.add_resolver(&t.admin, &voter_a);
    t.client.add_resolver(&t.admin, &voter_b);

    t.client.vote_on_challenge(&t.admin, &id, &true);
    t.client.vote_on_challenge(&voter_a, &id, &true);

    let submission = t.client.get_oracle_submission(&id);
    let now = t.env.ledger().timestamp();
    if now < submission.council_deadline {
        advance_time(&t.env, submission.council_deadline - now);
    }

    // Two votes against a quorum of three: rejected with a dedicated error.
    assert_eq!(
        t.client.try_resolve_challenge(&t.admin, &id, &true),
        Err(Ok(MarketError::QuorumNotMet))
    );

    t.client.vote_on_challenge(&voter_b, &id, &true);
    t.client.resolve_challenge(&t.admin, &id, &true);

    let finalized = t.client.get_oracle_submission(&id);
    assert_eq!(finalized.state, OracleState::Finalized);
    let market = t.client.get_market(&id);
    assert!(market.resolved);
    assert!(market.outcome);
}

#[test]
fn test_challenge_timeout_fallback_without_quorum() {
    let t = setup();
    let id = escalate_for_quorum(&t);

    // Quorum deliberately unreachable with a single council vote.
    t.client.set_council_quorum(&t.admin, &5);
    t.client.vote_on_challenge(&t.admin, &id, &true);

    let submission = t.client.get_oracle_submission(&id);
    let now = t.env.ledger().timestamp();
    advance_time(&t.env, submission.council_deadline - now + 1);

    t.client.finalize_challenge_timeout(&id);

    let finalized = t.client.get_oracle_submission(&id);
    assert_eq!(finalized.state, OracleState::Finalized);
    let market = t.client.get_market(&id);
    assert!(market.resolved);
    // The submitted outcome stands and bonds were returned, not confiscated.
    assert_eq!(market.outcome, finalized.outcome);
}

#[test]
fn test_set_council_quorum_rejects_non_admin_and_zero() {
    let t = setup();
    let rando = Address::generate(&t.env);
    assert_eq!(
        t.client.try_set_council_quorum(&rando, &2),
        Err(Ok(MarketError::NotAdmin))
    );
    assert_eq!(
        t.client.try_set_council_quorum(&t.admin, &0),
        Err(Ok(MarketError::InvalidQuorum))
    );
}

// â”€â”€ #1154: reentrancy-style guard around claim payout â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// claim must persist entry.claimed BEFORE any external call (token transfer,
// leaderboard cross-call). This test drives the claim path twice inside the
// contract frame and asserts the second, nested attempt fails with
// AlreadyClaimed while exactly one payout leaves the contract. If the flag
// ever moves after the transfer, the nested call succeeds and this fails.
#[test]
fn test_nested_claim_during_payout_fails_and_pays_once() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);
    t.client.place_bet(&alice, &id, &true, &100_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &100_0000000_i128);

    let alice_pre_claim = t.xlm.balance(&alice);
    let contract_pre_claim = t.xlm.balance(&t.market_id);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);

    // Simulate a malicious token / leaderboard callback re-entering claim
    // while the outer claim is still mid-flight: both attempts run inside one
    // contract frame, mirroring the nesting such a callback would create.
    t.env.as_contract(&t.market_id, || {
        PredictionMarketContract::claim(t.env.clone(), alice.clone(), id).unwrap();
        let nested = PredictionMarketContract::claim(t.env.clone(), alice.clone(), id);
        assert_eq!(nested, Err(MarketError::AlreadyClaimed));
    });

    // Exactly one payout happened.
    assert_eq!(t.xlm.balance(&alice) - alice_pre_claim, 196_0000000);
    assert_eq!(t.xlm.balance(&t.market_id), contract_pre_claim - 196_0000000);
    // The persisted flag is set, so any later client-level claim also fails.
    let bet = t.client.get_bet(&id, &alice);
    assert!(bet.claimed);
    assert!(t.client.try_claim(&alice, &id).is_err());
}

// â”€â”€ #1155: entrypoint CPU / memory budget baselines â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
//
// Fee sponsorship pays for every user transaction, so each public entrypoint
// carries a regression ceiling. The ceilings are intentionally generous: the
// goal is to fail loudly on order-of-magnitude regressions, not to pin exact
// numbers. Documented baseline table (stroop-free units):
//
//   entrypoint          cpu instruction ceiling   memory bytes ceiling
//   get_config                       5_000_000_000            2_000_000
//   get_market                       5_000_000_000            2_000_000
//   create_market                    5_000_000_000            2_000_000
//   place_bet                        5_000_000_000            2_000_000
//   claim                            5_000_000_000            2_000_000
//
// A regression message names the entrypoint and both measured values, so CI
// output is actionable without opening the test source.
const ENTRYPOINT_CPU_CEILING: u64 = 5_000_000_000;
const ENTRYPOINT_MEM_CEILING: u64 = 2_000_000;

fn entrypoint_budget(env: &Env, name: &str, call: impl FnOnce()) {
    env.budget().reset_default();
    call();
    let cpu = env.budget().cpu_instruction_cost();
    let mem = env.budget().memory_bytes_cost();
    assert!(
        cpu > 0 && cpu <= ENTRYPOINT_CPU_CEILING,
        "entrypoint budget regression for {}: cpu instructions {} exceeds ceiling {}",
        name,
        cpu,
        ENTRYPOINT_CPU_CEILING
    );
    assert!(
        mem > 0 && mem <= ENTRYPOINT_MEM_CEILING,
        "entrypoint budget regression for {}: memory bytes {} exceeds ceiling {}",
        name,
        mem,
        ENTRYPOINT_MEM_CEILING
    );
}

#[test]
fn test_public_entrypoint_cpu_and_memory_budgets_under_realistic_state() {
    let t = setup();
    let id = create_test_market(&t);
    seed_both_sides(&t, id);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);
    t.client.place_bet(&alice, &id, &true, &100_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &100_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);

    entrypoint_budget(&t.env, "get_config", || {
        t.client.get_config();
    });
    entrypoint_budget(&t.env, "get_market", || {
        t.client.get_market(&id);
    });
    entrypoint_budget(&t.env, "create_market", || {
        t.client.create_market(
            &t.admin,
            &String::from_str(&t.env, "Budget baseline market?"),
            &String::from_str(&t.env, ""),
            &Category::Science,
            &3600_u64,
        );
    });
    entrypoint_budget(&t.env, "claim", || {
        t.client.claim(&alice, &id);
    });
}

// â”€â”€ #799: named constants keep their original values â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// ── #1134: get_markets_by_status pages stay inside the default budget ──────
//
// Creates 500 markets (stepping past the creation rate window) and shows that
// both a matching page and a sparse/non-matching status walk only a bounded
// scan window under the default CPU/memory budget.

#[test]
fn test_markets_by_status_page_is_bounded_under_default_budget() {
    let t = setup();
    // 500 markets, 10 per rate window (MAX_MARKETS_PER_HOUR).
    for i in 0..500u32 {
        if i > 0 && i % 10 == 0 {
            advance_time(&t.env, RATE_WINDOW_SECS + 1);
        }
        t.client.create_market(
            &t.admin,
            &String::from_str(&t.env, "Budget bound market"),
            &String::from_str(&t.env, ""),
            &Category::Other,
            &MAX_MARKET_DURATION,
        );
    }
    assert_eq!(t.client.get_market_count(), 500);

    // Matching page: 50 open markets, ids ordered and contiguous from start.
    entrypoint_budget(&t.env, "get_open_markets", || {
        let page = t.client.get_open_markets(&1u64, &50u32);
        assert_eq!(page.len(), 50);
        assert_eq!(page.get(0).unwrap().id, 1);
        assert_eq!(page.get(49).unwrap().id, 50);
    });

    // Sparse status: no cancelled markets exist, so a naive walk would scan all
    // 500 ids. The scan cap keeps this inside the default budget.
    entrypoint_budget(&t.env, "get_cancelled_markets", || {
        let page = t.client.get_cancelled_markets(&1u64, &50u32);
        assert_eq!(page.len(), 0);
    });

    // Deterministic page boundary: next open page continues at id 51.
    entrypoint_budget(&t.env, "get_open_markets_page2", || {
        let page = t.client.get_open_markets(&51u64, &50u32);
        assert_eq!(page.len(), 50);
        assert_eq!(page.get(0).unwrap().id, 51);
    });
}


#[test]
fn named_constants_match_previous_literals() {
    assert_eq!(RATE_WINDOW_SECS, 3_600);
    assert_eq!(MIN_MARKET_DURATION, 3_600);
    assert_eq!(MAX_MARKET_DURATION, 31_536_000);
    assert_eq!(CHALLENGE_WINDOW, 86_400);
    assert_eq!(COUNCIL_WINDOW, 259_200);
    assert_eq!(CANCELLATION_DEADLINE, 604_800);
    assert_eq!(MIN_BET, 10_000_000);
    assert_eq!(SUBMITTER_BOND, 100_0000000);
    assert_eq!(DISPUTER_BOND, 200_0000000);
    // The submitter's share of a forfeited bond is still exactly half.
    for bond in [0_i128, 1, 3, DISPUTER_BOND, DISPUTER_BOND + 1] {
        assert_eq!(bond * SUBMITTER_WIN_SHARE_BPS / BPS_DENOM, bond / 2);
    }
}

// -- #1131: bet_increased event on same-side top-up --------------------------

#[test]
fn test_bet_increased_event_on_second_same_side_bet() {
    let t = setup();
    let id = create_test_market(&t);
    let user = funded_user(&t, 500_0000000);

    t.client.place_bet(&user, &id, &true, &100_0000000_i128);

    t.client.place_bet(&user, &id, &true, &50_0000000_i128);
    assert_market_events(&t, vec![&t.env, ev(&t, &BetIncreasedEvent {
        market_id: id,
        bettor: user.clone(),
        delta: 50_0000000,
        new_total: 150_0000000,
    })]);
}

#[test]
fn test_first_bet_does_not_emit_bet_increased() {
    let t = setup();
    let id = create_test_market(&t);
    let user = funded_user(&t, 500_0000000);

    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    // First bet: only the bettor-index / market writes � no bet_increased.
    assert_market_events(&t, Vec::new(&t.env));
}

// -- #1132: typed error when claim runs before finalization ------------------

#[test]
#[should_panic(expected = "Error(Contract, #37)")]
fn test_reject_claim_during_open_challenge_window() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    // Challenge window is open; claim must fail with PendingFinalization.
    t.client.claim(&m.yes_bettor, &m.id);
}

#[test]
#[should_panic(expected = "Error(Contract, #37)")]
fn test_reject_claim_for_during_open_challenge_window() {
    let t = setup();
    let m = expired_market_with_bets(&t);
    let submitter = funded_user(&t, SUB_BOND);
    t.client.submit_outcome(&submitter, &m.id, &true, &SUB_BOND);
    let sponsor = funded_user(&t, 1_0000000);
    t.client.claim_for(&sponsor, &m.yes_bettor, &m.id);
}

#[test]
fn test_reject_claim_pending_finalization_error_code() {
    // Documented error code for #1132.
    assert_eq!(MarketError::PendingFinalization as u32, 37);
}

// -- #1133: get_claimable view -----------------------------------------------

#[test]
fn test_get_claimable_winner_matches_claim_amount() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);
    t.client.place_bet(&alice, &id, &true, &100_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &100_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);

    let expected = t.client.get_claimable(&id, &alice);
    assert_eq!(expected, 196_0000000);

    let pre = t.xlm.balance(&alice);
    t.client.claim(&alice, &id);
    assert_eq!(t.xlm.balance(&alice) - pre, expected);
}

#[test]
fn test_get_claimable_loser_returns_zero() {
    let t = setup();
    let id = create_test_market(&t);
    let alice = Address::generate(&t.env);
    let bob = Address::generate(&t.env);
    fund_user(&t, &alice, 200_0000000);
    fund_user(&t, &bob, 200_0000000);
    t.client.place_bet(&alice, &id, &true, &100_0000000_i128);
    t.client.place_bet(&bob, &id, &false, &100_0000000_i128);
    advance_time(&t.env, 3601);
    t.client.resolve_market(&t.admin, &id, &true);

    assert_eq!(t.client.get_claimable(&id, &bob), 0);
}

#[test]
fn test_get_claimable_cancelled_returns_refundable_gross() {
    let t = setup();
    let id = create_test_market(&t);
    let user = funded_user(&t, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    t.client.cancel_market(&t.admin, &id);

    // Refundable = gross (100 XLM), matching cancel_refund.
    assert_eq!(t.client.get_claimable(&id, &user), 100_0000000);

    let refunded = t.client.cancel_refund(&user, &id);
    assert_eq!(refunded, 100_0000000);
    // After refund gross is zeroed.
    assert_eq!(t.client.get_claimable(&id, &user), 0);
}

#[test]
fn test_get_claimable_unresolved_and_no_bet_return_zero() {
    let t = setup();
    let id = create_test_market(&t);
    let user = funded_user(&t, 200_0000000);
    t.client.place_bet(&user, &id, &true, &100_0000000_i128);
    // Unresolved market: nothing claimable yet.
    assert_eq!(t.client.get_claimable(&id, &user), 0);
    // No bet at all.
    let stranger = Address::generate(&t.env);
    assert_eq!(t.client.get_claimable(&id, &stranger), 0);
}

// -- #1135: image_url validation ---------------------------------------------

#[test]
fn test_create_market_accepts_valid_https_image_url() {
    let t = setup();
    let id = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Valid image?"),
        &String::from_str(&t.env, "https://example.com/img.png"),
        &Category::Other,
        &3600_u64,
    );
    assert_eq!(t.client.get_market(&id).image_url, String::from_str(&t.env, "https://example.com/img.png"));
}

#[test]
fn test_create_market_accepts_empty_image_url() {
    let t = setup();
    let id = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Empty image?"),
        &String::from_str(&t.env, ""),
        &Category::Other,
        &3600_u64,
    );
    assert_eq!(t.client.get_market(&id).image_url, String::from_str(&t.env, ""));
}

#[test]
#[should_panic(expected = "Error(Contract, #38)")]
fn test_reject_create_market_non_https_image_url() {
    let t = setup();
    t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Bad scheme?"),
        &String::from_str(&t.env, "http://example.com/img.png"),
        &Category::Other,
        &3600_u64,
    );
}

#[test]
#[should_panic(expected = "Error(Contract, #38)")]
fn test_reject_create_market_image_url_over_length() {
    let t = setup();
    // 513 bytes > MAX_IMAGE_URL_LEN (512)
    let mut raw = [b'a'; 513];
    raw[..8].copy_from_slice(b"https://");
    let long = String::from_bytes(&t.env, &raw);
    assert_eq!(long.len(), 513);
    t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Too long?"),
        &long,
        &Category::Other,
        &3600_u64,
    );
}

#[test]
fn test_image_url_at_max_length_accepted() {
    let t = setup();
    // Exactly 512 bytes is allowed.
    let mut raw = [b'a'; 512];
    raw[..8].copy_from_slice(b"https://");
    let url = String::from_bytes(&t.env, &raw);
    assert_eq!(url.len(), 512);
    let id = t.client.create_market(
        &t.admin,
        &String::from_str(&t.env, "Max length?"),
        &url,
        &Category::Other,
        &3600_u64,
    );
    assert_eq!(t.client.get_market(&id).image_url.len(), 512);
}
