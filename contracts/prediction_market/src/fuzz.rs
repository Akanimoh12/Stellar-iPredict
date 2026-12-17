extern crate std;

use proptest::prelude::*;
use std::panic;

use crate::{split_fee, winner_payout};

const MAX_LOSSLESS_AMOUNT: i128 = i128::MAX / 200;

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn split_fee_is_exact_and_non_negative(amount in 1i128..=MAX_LOSSLESS_AMOUNT) {
        let (platform_fee, referral_fee, net) = split_fee(amount);
        prop_assert!(platform_fee >= 0);
        prop_assert!(referral_fee >= 0);
        prop_assert!(net >= 0);
        prop_assert_eq!(platform_fee + referral_fee + net, amount);
    }

    #[test]
    fn split_fee_panics_above_safe_range(amount in (MAX_LOSSLESS_AMOUNT + 1)..=i128::MAX) {
        prop_assert!(panic::catch_unwind(|| split_fee(amount)).is_err());
    }

    #[test]
    fn winner_payouts_are_at_least_net_and_within_pool(
        nets in prop::collection::vec(1i128..=1_000_000_000_000i128, 1..=8),
        losing_side in 0i128..=1_000_000_000_000i128,
    ) {
        let winning_side: i128 = nets.iter().sum();
        let total_pool = winning_side + losing_side;
        let mut paid: i128 = 0;
        for net in nets {
            let payout = winner_payout(net, total_pool, winning_side);
            prop_assert!(payout >= net);
            paid += payout;
        }
        prop_assert!(paid <= total_pool);
    }

    #[test]
    fn winner_payout_panics_on_overflow(
        net in (i128::MAX / 2 + 1)..=i128::MAX,
        total_pool in 2i128..=1_000i128,
    ) {
        prop_assert!(panic::catch_unwind(|| winner_payout(net, total_pool, 1)).is_err());
    }
}

#[test]
fn split_fee_keeps_every_stroop() {
    let (platform_fee, referral_fee, net) = split_fee(10_000_001);
    assert_eq!(
        (platform_fee, referral_fee, net),
        (150_000, 50_000, 9_800_001)
    );
    assert_eq!(platform_fee + referral_fee + net, 10_000_001);
}
