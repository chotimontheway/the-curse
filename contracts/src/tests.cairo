use core::poseidon::poseidon_hash_span;
use starknet::syscalls::deploy_syscall;
use starknet::testing::{set_block_hash, set_block_number, set_block_timestamp, set_contract_address};
use starknet::{ContractAddress, SyscallResultTrait};
use crate::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use crate::game::{
    Config, CurseGame, ICurseGameDispatcher, ICurseGameDispatcherTrait, ITEM_CHARM, ITEM_MIRROR,
    STATUS_CANCELLED, STATUS_FROZEN, STATUS_PLAYING, STATUS_RESULT, STATUS_STARTING,
};
use crate::mock_erc20::MockERC20;
use crate::mock_erc20::MockERC20::{IMintDispatcher, IMintDispatcherTrait};

const STRK: u256 = 1_000_000_000_000_000_000;

fn addr(v: felt252) -> ContractAddress {
    v.try_into().unwrap()
}
fn owner() -> ContractAddress { addr('owner') }
fn fate() -> ContractAddress { addr('fate') }
fn treasury() -> ContractAddress { addr('treasury') }
fn player(i: u32) -> ContractAddress { addr(1000 + i.into()) }

fn setup(min_players: u32, max_players: u32) -> (ICurseGameDispatcher, IERC20Dispatcher) {
    set_block_number(100);
    set_block_timestamp(1_000_000);
    let (token_addr, _) = deploy_syscall(MockERC20::TEST_CLASS_HASH, 0, array![].span(), false).unwrap_syscall();
    let cfg = Config {
        owner: owner(),
        fate: fate(),
        token: token_addr,
        treasury: treasury(),
        entry_fee: 10 * STRK,
        pass_base: 2 * STRK,
        lantern_base: 5 * STRK,
        charm_price: 3 * STRK,
        mirror_price: 4 * STRK,
        smoke_price: 2 * STRK,
        max_pass_purchases: 5,
        max_lanterns: 3,
        min_players,
        max_players,
        treasury_bps: 1000,
        challenge_seconds: 86400,
        cancel_grace: 3600,
        stall_timeout: 86400,
        antidote_commit_start: 12 * 3600,
        antidote_commit_end: 18 * 3600,
        antidote_reveal_end: 19 * 3600,
        randomness_delay: 11,
    };
    let mut calldata = array![];
    cfg.serialize(ref calldata);
    let (game_addr, _) = deploy_syscall(CurseGame::TEST_CLASS_HASH, 0, calldata.span(), false).unwrap_syscall();
    let token = IERC20Dispatcher { contract_address: token_addr };
    let mint = IMintDispatcher { contract_address: token_addr };
    let mut i: u32 = 0;
    while i < max_players {
        mint.mint(player(i), 1000 * STRK);
        set_contract_address(player(i));
        token.approve(game_addr, 1000 * STRK);
        i += 1;
    }
    (ICurseGameDispatcher { contract_address: game_addr }, token)
}

fn as_(who: ContractAddress) {
    set_contract_address(who);
}

fn join_all(game: ICurseGameDispatcher, round: u64, n: u32) {
    let mut i: u32 = 0;
    while i < n {
        as_(player(i));
        game.join(round);
        i += 1;
    }
}

// Creates a round with n players and opens it (setup randomness included).
fn playing_round(n: u32) -> (ICurseGameDispatcher, IERC20Dispatcher, u64) {
    let (game, token) = setup(2, n);
    as_(owner());
    let round = game.create_round(1_000_000);
    join_all(game, round, n);
    as_(fate());
    game.start_round(round, 'players', n, 'secret');
    set_block_hash(101, 'blockhash101');
    set_block_number(111);
    game.open_round(round, 'state0', array![0, 1]);
    (game, token, round)
}

// Fate resolves one epoch. `purchases` is the purchase count the batch credits.
fn resolve_epoch(game: ICurseGameDispatcher, round: u64, purchases: u32, eliminated: Array<u32>, game_over: bool) {
    as_(fate());
    let r = game.get_round(round);
    let b = 200 + r.open_epoch.into() * 20;
    set_block_number(b);
    game.commit_epoch(round, r.open_epoch, 'actions', purchases);
    set_block_hash(b + 1, 'bh');
    set_block_number(b + 11);
    game.finalize_epoch(round, r.open_epoch, 'state', array![], eliminated, false, game_over);
}

fn bid_hash(bid: u256, salt: felt252, who: ContractAddress) -> felt252 {
    poseidon_hash_span(array![bid.low.into(), bid.high.into(), salt, who.into()].span())
}

#[test]
fn test_join_and_pool() {
    let (game, token) = setup(2, 4);
    as_(owner());
    let round = game.create_round(1_000_000);
    join_all(game, round, 3);
    let r = game.get_round(round);
    assert(r.player_count == 3, 'count');
    assert(r.pool == 30 * STRK, 'pool');
    assert(token.balance_of(game.contract_address) == 30 * STRK, 'escrow');
    assert(game.player_at(round, 2) == player(2), 'index');
}

#[test]
#[should_panic]
fn test_double_join_fails() {
    let (game, _) = setup(2, 4);
    as_(owner());
    let round = game.create_round(1_000_000);
    as_(player(0));
    game.join(round);
    game.join(round);
}

#[test]
fn test_setup_randomness_needs_delay_and_uses_block_hash() {
    let (game, _) = setup(2, 3);
    as_(owner());
    let round = game.create_round(1_000_000);
    join_all(game, round, 3);
    as_(fate());
    game.start_round(round, 'players', 3, 'secret');
    assert(game.get_round(round).status == STATUS_STARTING, 'starting');
    assert(game.get_round(round).secret_commit == 'secret', 'secret stored');
    set_block_hash(101, 'blockhash101');
    set_block_number(111);
    game.open_round(round, 'state0', array![1]);
    let r = game.get_round(round);
    assert(r.status == STATUS_PLAYING, 'playing');
    let expected = poseidon_hash_span(array!['blockhash101', round.into(), 'setup'].span());
    assert(r.seed == expected, 'seed');
}

#[test]
#[should_panic]
fn test_open_too_early_fails() {
    let (game, _) = setup(2, 3);
    as_(owner());
    let round = game.create_round(1_000_000);
    join_all(game, round, 3);
    as_(fate());
    game.start_round(round, 'players', 3, 'secret');
    set_block_number(105);
    game.open_round(round, 'state0', array![1]);
}

#[test]
fn test_epoch_commit_finalize_and_elimination() {
    let (game, _, round) = playing_round(3);
    set_block_number(200);
    game.commit_epoch(round, 0, 'actions0', 0);
    set_block_hash(201, 'bh201');
    set_block_number(211);
    game.finalize_epoch(round, 0, 'state1', array![0, 2], array![1], false, false);
    let info = game.get_epoch(round, 0);
    assert(info.finalized, 'finalized');
    assert(info.randomness == poseidon_hash_span(array!['bh201', round.into(), 0].span()), 'randomness');
    assert(game.get_round(round).open_epoch == 1, 'next epoch');
    assert(game.player_stats(round, player(1)).eliminated, 'eliminated');
}

#[test]
#[should_panic]
fn test_only_fate_commits() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.commit_epoch(round, 0, 'actions0', 0);
}

#[test]
fn test_anyone_can_reveal_randomness() {
    let (game, _, round) = playing_round(3);
    set_block_number(200);
    game.commit_epoch(round, 0, 'actions0', 0);
    set_block_hash(201, 'bh201');
    set_block_number(215);
    as_(player(2));
    let r = game.reveal_randomness(round, 0);
    assert(r == poseidon_hash_span(array!['bh201', round.into(), 0].span()), 'randomness');
}

#[test]
fn test_pass_prices_double_and_night_market_halves() {
    let (game, token, round) = playing_round(3);
    as_(player(0));
    assert(game.pass_price(round, player(0), 3) == 14 * STRK, 'price 2+4+8');
    let before = token.balance_of(player(0));
    game.buy_passes(round, 3);
    assert(before - token.balance_of(player(0)) == 14 * STRK, 'paid');
    assert(game.player_stats(round, player(0)).passes_bought == 3, 'bought');
    assert(game.pass_price(round, player(0), 1) == 16 * STRK, 'next 16');
    // Lantern floor: max(5, 2 * 16) = 32
    assert(game.lantern_price(round, player(0), 1) == 32 * STRK, 'lantern floor');
    // Night market for the next epoch halves prices.
    as_(fate());
    set_block_number(200);
    game.commit_epoch(round, 0, 'a', 1);
    set_block_hash(201, 'h');
    set_block_number(211);
    game.finalize_epoch(round, 0, 's', array![], array![], true, false);
    assert(game.item_price(round, player(0), ITEM_MIRROR, 2) == 6 * STRK, 'half of 4+8');
    let r = game.get_round(round);
    assert(r.pool == 30 * STRK + 14 * STRK, 'pool grows');
}

#[test]
#[should_panic]
fn test_pass_limit() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.buy_passes(round, 6);
}

#[test]
#[should_panic]
fn test_eliminated_cannot_buy() {
    let (game, _, round) = playing_round(3);
    resolve_epoch(game, round, 0, array![1], false);
    as_(player(1));
    game.buy_passes(round, 1);
}

#[test]
fn test_antidote_auction() {
    let (game, token, round) = playing_round(3);
    let open = game.get_round(round).open_time;
    set_block_timestamp(open + 13 * 3600);
    let h0 = poseidon_hash_span(array![(7 * STRK).low.into(), 0, 'salt0', player(0).into()].span());
    let h1 = poseidon_hash_span(array![(9 * STRK).low.into(), 0, 'salt1', player(1).into()].span());
    as_(player(0));
    game.antidote_commit(round, h0, 20 * STRK);
    as_(player(1));
    game.antidote_commit(round, h1, 15 * STRK);
    set_block_timestamp(open + 18 * 3600 + 5);
    as_(player(0));
    game.antidote_reveal(round, 7 * STRK, 'salt0');
    as_(player(1));
    game.antidote_reveal(round, 9 * STRK, 'salt1');
    set_block_timestamp(open + 19 * 3600);
    game.antidote_settle(round);
    let r = game.get_round(round);
    assert(r.antidote_winner == player(1), 'winner');
    assert(r.pool == 30 * STRK + 9 * STRK, 'bid to pool');
    assert(r.purchase_count == 1, 'antidote counts as a purchase');
    assert(game.player_stats(round, player(1)).paid == 19 * STRK, 'bid is refundable');
    let b0 = token.balance_of(player(0));
    as_(player(0));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(0)) - b0 == 20 * STRK, 'loser refunded');
    let b1 = token.balance_of(player(1));
    as_(player(1));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(1)) - b1 == 6 * STRK, 'winner gets change');
}

#[test]
#[should_panic]
fn test_antidote_bad_reveal() {
    let (game, _, round) = playing_round(3);
    let open = game.get_round(round).open_time;
    set_block_timestamp(open + 13 * 3600);
    let h0 = poseidon_hash_span(array![(7 * STRK).low.into(), 0, 'salt0', player(0).into()].span());
    as_(player(0));
    game.antidote_commit(round, h0, 20 * STRK);
    set_block_timestamp(open + 18 * 3600 + 5);
    game.antidote_reveal(round, 8 * STRK, 'salt0');
}

#[test]
fn test_result_challenge_window_and_claims() {
    let (game, token, round) = playing_round(3);
    resolve_epoch(game, round, 0, array![1, 2], true);
    as_(fate());
    // pool 30: 27 max to players (treasury 10%)
    game.submit_result(round, 'bundle', array![20 * STRK, 5 * STRK, 2 * STRK]);
    assert(game.get_round(round).status == STATUS_RESULT, 'result');
    let open = game.get_round(round).finalize_after;
    set_block_timestamp(open);
    let b = token.balance_of(player(0));
    as_(player(0));
    game.claim(round);
    assert(token.balance_of(player(0)) - b == 20 * STRK, 'winner paid');
    game.claim_treasury(round);
    assert(token.balance_of(treasury()) == 3 * STRK, 'treasury');
}

#[test]
#[should_panic]
fn test_claim_before_window_fails() {
    let (game, _, round) = playing_round(3);
    resolve_epoch(game, round, 0, array![1, 2], true);
    as_(fate());
    game.submit_result(round, 'bundle', array![20 * STRK, 5 * STRK, 2 * STRK]);
    as_(player(0));
    game.claim(round);
}

#[test]
#[should_panic]
fn test_payouts_cannot_eat_treasury() {
    let (game, _, round) = playing_round(3);
    resolve_epoch(game, round, 0, array![1, 2], true);
    as_(fate());
    game.submit_result(round, 'bundle', array![20 * STRK, 5 * STRK, 3 * STRK]);
}

#[test]
fn test_freeze_and_resolve() {
    let (game, token, round) = playing_round(3);
    resolve_epoch(game, round, 0, array![1, 2], true);
    as_(fate());
    game.submit_result(round, 'bundle', array![27 * STRK, 0, 0]);
    as_(owner());
    game.freeze_round(round);
    assert(game.get_round(round).status == STATUS_FROZEN, 'frozen');
    game.resolve_round(round, 'bundle2', array![0, 27 * STRK, 0]);
    let b = token.balance_of(player(1));
    as_(player(1));
    game.claim(round);
    assert(token.balance_of(player(1)) - b == 27 * STRK, 'resolved payout');
}

#[test]
fn test_cancel_and_refund_when_under_minimum() {
    let (game, token) = setup(5, 6);
    as_(owner());
    let round = game.create_round(1_000_000);
    join_all(game, round, 3);
    set_block_timestamp(1_000_000 + 3600);
    as_(player(1));
    game.cancel_round(round);
    assert(game.get_round(round).status == STATUS_CANCELLED, 'cancelled');
    let b = token.balance_of(player(1));
    game.claim_refund(round);
    assert(token.balance_of(player(1)) - b == 10 * STRK, 'refund');
}

#[test]
fn test_stalled_round_refunds_everything_paid() {
    let (game, token, round) = playing_round(3);
    as_(player(0));
    game.buy_passes(round, 2);
    let open = game.get_round(round).last_progress;
    set_block_timestamp(open + 86400);
    as_(player(2));
    game.cancel_round(round);
    let b = token.balance_of(player(0));
    as_(player(0));
    game.claim_refund(round);
    assert(token.balance_of(player(0)) - b == 16 * STRK, 'entry + passes');
}

// The Fate server computes epoch randomness off-chain with starknet.js
// (hash.computePoseidonHashOnElements); it must match poseidon_hash_span.
#[test]
fn test_poseidon_matches_starknet_js() {
    let h = poseidon_hash_span(array![1, 2, 3].span());
    assert(h == 0x2f0d8840bcf3bc629598d8a6cc80cb7c0d9e52d93dab244bbf9cd0dca0ad082, 'poseidon mismatch');
}

#[test]
#[should_panic]
fn test_start_round_rejects_a_stale_player_count() {
    let (game, _) = setup(2, 4);
    as_(owner());
    let round = game.create_round(1_000_000);
    join_all(game, round, 3);
    as_(fate());
    game.start_round(round, 'players', 2, 'secret');
}

#[test]
#[should_panic]
fn test_start_round_needs_a_secret_commit() {
    let (game, _) = setup(2, 4);
    as_(owner());
    let round = game.create_round(1_000_000);
    join_all(game, round, 3);
    as_(fate());
    game.start_round(round, 'players', 3, 0);
}

#[test]
fn test_purchases_are_numbered_with_their_epoch() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.buy_passes(round, 1);
    as_(player(1));
    game.buy_item(round, ITEM_CHARM, 1);
    assert(game.get_round(round).purchase_count == 2, 'two purchases');
    resolve_epoch(game, round, 2, array![], false);
    assert(game.get_round(round).open_epoch == 1, 'next epoch');
}

#[test]
#[should_panic]
fn test_commit_must_credit_every_purchase() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.buy_passes(round, 1);
    resolve_epoch(game, round, 0, array![], false);
}

#[test]
#[should_panic]
fn test_shop_closed_while_an_epoch_resolves() {
    let (game, _, round) = playing_round(3);
    as_(fate());
    set_block_number(200);
    game.commit_epoch(round, 0, 'actions', 0);
    as_(player(0));
    game.buy_passes(round, 1);
}

#[test]
#[should_panic]
fn test_shop_closed_after_game_over() {
    let (game, _, round) = playing_round(3);
    resolve_epoch(game, round, 0, array![1, 2], true);
    as_(player(0));
    game.buy_passes(round, 1);
}

#[test]
#[should_panic]
fn test_submit_result_needs_game_over() {
    let (game, _, round) = playing_round(3);
    as_(fate());
    game.submit_result(round, 'bundle', array![20 * STRK, 5 * STRK, 2 * STRK]);
}

#[test]
fn test_item_prices_double_per_kind() {
    let (game, token, round) = playing_round(3);
    as_(player(0));
    assert(game.item_price(round, player(0), ITEM_MIRROR, 3) == 28 * STRK, '4+8+16');
    let before = token.balance_of(player(0));
    game.buy_item(round, ITEM_MIRROR, 2);
    assert(before - token.balance_of(player(0)) == 12 * STRK, 'paid 4+8');
    assert(game.item_price(round, player(0), ITEM_MIRROR, 1) == 16 * STRK, 'next 16');
    assert(game.item_price(round, player(0), ITEM_CHARM, 1) == 3 * STRK, 'other kinds unaffected');
}

#[test]
#[should_panic]
fn test_eliminated_player_cannot_reveal() {
    let (game, _, round) = playing_round(3);
    let open = game.get_round(round).open_time;
    set_block_timestamp(open + 13 * 3600);
    as_(player(1));
    game.antidote_commit(round, bid_hash(9 * STRK, 's1', player(1)), 15 * STRK);
    resolve_epoch(game, round, 0, array![1], false);
    set_block_timestamp(open + 18 * 3600 + 5);
    as_(player(1));
    game.antidote_reveal(round, 9 * STRK, 's1');
}

#[test]
fn test_dead_winner_voids_the_auction() {
    let (game, token, round) = playing_round(3);
    let open = game.get_round(round).open_time;
    set_block_timestamp(open + 13 * 3600);
    as_(player(1));
    game.antidote_commit(round, bid_hash(9 * STRK, 's1', player(1)), 15 * STRK);
    set_block_timestamp(open + 18 * 3600 + 5);
    game.antidote_reveal(round, 9 * STRK, 's1');
    resolve_epoch(game, round, 0, array![1], false);
    set_block_timestamp(open + 19 * 3600);
    game.antidote_settle(round);
    let r = game.get_round(round);
    assert(r.antidote_settled && r.antidote_void, 'void');
    assert(r.pool == 30 * STRK, 'nothing added');
    let b = token.balance_of(player(1));
    as_(player(1));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(1)) - b == 15 * STRK, 'full deposit back');
}

#[test]
fn test_cancel_after_settle_returns_the_winning_bid() {
    let (game, token, round) = playing_round(3);
    let open = game.get_round(round).open_time;
    let b = token.balance_of(player(1));
    set_block_timestamp(open + 13 * 3600);
    as_(player(1));
    game.antidote_commit(round, bid_hash(9 * STRK, 's1', player(1)), 15 * STRK);
    set_block_timestamp(open + 18 * 3600 + 5);
    game.antidote_reveal(round, 9 * STRK, 's1');
    set_block_timestamp(open + 19 * 3600);
    game.antidote_settle(round);
    game.antidote_withdraw(round);
    // Fate stalls: anyone cancels, the winner gets entry + bid back via the refund.
    set_block_timestamp(open + 19 * 3600 + 86400);
    as_(player(2));
    game.cancel_round(round);
    as_(player(1));
    game.claim_refund(round);
    // b was read after the entry fee: the refund also returns those 10 STRK.
    assert(token.balance_of(player(1)) == b + 10 * STRK, 'whole outlay back');
}

#[test]
fn test_unrevealed_bid_forfeits_ten_percent() {
    let (game, token, round) = playing_round(3);
    let open = game.get_round(round).open_time;
    set_block_timestamp(open + 13 * 3600);
    as_(player(0));
    game.antidote_commit(round, bid_hash(7 * STRK, 's0', player(0)), 20 * STRK);
    as_(player(1));
    game.antidote_commit(round, bid_hash(9 * STRK, 's1', player(1)), 15 * STRK);
    set_block_timestamp(open + 18 * 3600 + 5);
    game.antidote_reveal(round, 9 * STRK, 's1');
    set_block_timestamp(open + 19 * 3600);
    game.antidote_settle(round);
    let b = token.balance_of(player(0));
    as_(player(0));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(0)) - b == 18 * STRK, '90% back');
    assert(game.forfeits() == 2 * STRK, 'forfeit kept');
    game.claim_forfeits();
    assert(token.balance_of(treasury()) == 2 * STRK, 'to treasury');
}

#[test]
fn test_game_over_during_auction_voids_it_and_results_go_through() {
    let (game, token, round) = playing_round(3);
    let open = game.get_round(round).open_time;
    set_block_timestamp(open + 13 * 3600);
    as_(player(0));
    game.antidote_commit(round, bid_hash(7 * STRK, 's0', player(0)), 20 * STRK);
    resolve_epoch(game, round, 0, array![1, 2], true);
    as_(fate());
    game.submit_result(round, 'bundle', array![27 * STRK, 0, 0]);
    let r = game.get_round(round);
    assert(r.status == STATUS_RESULT, 'result without waiting');
    assert(r.antidote_void, 'auction void');
    let b = token.balance_of(player(0));
    as_(player(0));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(0)) - b == 20 * STRK, 'deposit back');
}

#[test]
fn test_full_lobby_can_be_cancelled_after_grace() {
    let (game, _) = setup(2, 3);
    as_(owner());
    let round = game.create_round(1_000_000);
    join_all(game, round, 3);
    set_block_timestamp(1_000_000 + 3600);
    as_(player(0));
    game.cancel_round(round);
    assert(game.get_round(round).status == STATUS_CANCELLED, 'cancelled');
}

#[test]
#[should_panic]
fn test_lobby_closes_after_grace() {
    let (game, _) = setup(5, 6);
    as_(owner());
    let round = game.create_round(1_000_000);
    set_block_timestamp(1_000_000 + 3600);
    as_(player(0));
    game.join(round);
}

#[test]
fn test_unresolved_frozen_round_can_be_cancelled() {
    let (game, token, round) = playing_round(3);
    resolve_epoch(game, round, 0, array![1, 2], true);
    as_(fate());
    game.submit_result(round, 'bundle', array![27 * STRK, 0, 0]);
    as_(owner());
    game.freeze_round(round);
    let frozen_at = game.get_round(round).last_progress;
    set_block_timestamp(frozen_at + 3600);
    as_(player(2));
    game.cancel_round(round);
    let b = token.balance_of(player(2));
    game.claim_refund(round);
    assert(token.balance_of(player(2)) - b == 10 * STRK, 'refund');
}
