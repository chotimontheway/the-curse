use core::poseidon::poseidon_hash_span;
use starknet::syscalls::deploy_syscall;
use starknet::testing::{
    pop_log, set_block_hash, set_block_number, set_block_timestamp, set_contract_address,
};
use starknet::{ContractAddress, SyscallResultTrait};
use crate::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
use crate::game::{
    Config, CurseGame, ICurseGameDispatcher, ICurseGameDispatcherTrait, ITEM_CHARM, ITEM_MIRROR,
    STATUS_CANCELLED, STATUS_FROZEN, STATUS_OPEN, STATUS_PLAYING, STATUS_RESULT, STATUS_STARTING,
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

const NOW: u64 = 1_000_000;
const LEAD: u64 = 6 * 3600;
const MAX_LIVE: u32 = 3;
const FUNDED: u32 = 12;

fn base_config(token: ContractAddress) -> Config {
    Config {
        owner: owner(),
        fate: fate(),
        token,
        treasury: treasury(),
        min_entry_fee: 1 * STRK,
        max_entry_fee: 100 * STRK,
        min_players_floor: 2,
        max_players_cap: 10,
        max_live_rounds: MAX_LIVE,
        max_lobby_lead: LEAD,
        pass_bps: 2000,
        pass_step_bps: 1000,
        lantern_bps: 3000,
        charm_bps: 3000,
        mirror_bps: 4000,
        max_pass_purchases: 5,
        max_lanterns: 3,
        max_charms: 2,
        max_mirrors: 2,
        treasury_bps: 1000,
        challenge_seconds: 86400,
        cancel_grace: 3600,
        stall_timeout: 86400,
        antidote_commit_start: 12 * 3600,
        antidote_commit_end: 18 * 3600,
        antidote_reveal_end: 19 * 3600,
        randomness_delay: 11,
    }
}

fn deploy_token() -> ContractAddress {
    set_block_number(100);
    set_block_timestamp(NOW);
    let (token_addr, _) = deploy_syscall(MockERC20::TEST_CLASS_HASH, 0, array![].span(), false).unwrap_syscall();
    token_addr
}

fn deploy_game(cfg: Config) -> ContractAddress {
    let mut calldata = array![];
    cfg.serialize(ref calldata);
    let (game_addr, _) = deploy_syscall(CurseGame::TEST_CLASS_HASH, 0, calldata.span(), false).unwrap_syscall();
    game_addr
}

fn setup() -> (ICurseGameDispatcher, IERC20Dispatcher) {
    let token_addr = deploy_token();
    let game_addr = deploy_game(base_config(token_addr));
    let token = IERC20Dispatcher { contract_address: token_addr };
    let mint = IMintDispatcher { contract_address: token_addr };
    let mut i: u32 = 0;
    while i < FUNDED {
        mint.mint(player(i), 1000 * STRK);
        set_contract_address(player(i));
        token.approve(game_addr, 1000 * STRK);
        i += 1;
    }
    (ICurseGameDispatcher { contract_address: game_addr }, token)
}

// The owner opens a house room (no auto-join) starting now.
fn room(game: ICurseGameDispatcher, fee: u256, min_players: u32, max_players: u32) -> u64 {
    as_(owner());
    game.create_round(NOW, fee, min_players, max_players)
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
    let (game, token) = setup();
    let round = room(game, 10 * STRK, 2, n);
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
    let (game, token) = setup();
    let round = room(game, 10 * STRK, 2, 4);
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
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 2, 4);
    as_(player(0));
    game.join(round);
    game.join(round);
}

#[test]
fn test_setup_randomness_needs_delay_and_uses_block_hash() {
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 2, 3);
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
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 2, 3);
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
fn test_pass_prices_linear_lantern_flat_and_night_market_halves() {
    let (game, token, round) = playing_round(3);
    as_(player(0));
    // fee 10: passes cost 2, 3, 4, 5, 6
    assert(game.pass_price(round, player(0), 3) == 9 * STRK, 'price 2+3+4');
    let before = token.balance_of(player(0));
    game.buy_passes(round, 3);
    assert(before - token.balance_of(player(0)) == 9 * STRK, 'paid');
    assert(game.player_stats(round, player(0)).passes_bought == 3, 'bought');
    assert(game.pass_price(round, player(0), 1) == 5 * STRK, 'next 5');
    assert(game.pass_price(round, player(0), 2) == 11 * STRK, 'last two 5+6');
    // Lantern is flat (0.3 x fee) whatever was bought before.
    assert(game.lantern_price(round, player(0), 1) == 3 * STRK, 'lantern flat');
    assert(game.lantern_price(round, player(0), 3) == 9 * STRK, 'three lanterns');
    game.buy_lanterns(round, 1);
    assert(game.lantern_price(round, player(0), 1) == 3 * STRK, 'still flat');
    // Night market for the next epoch halves prices.
    as_(fate());
    set_block_number(200);
    game.commit_epoch(round, 0, 'a', 2);
    set_block_hash(201, 'h');
    set_block_number(211);
    game.finalize_epoch(round, 0, 's', array![], array![], true, false);
    assert(game.item_price(round, player(0), ITEM_MIRROR, 2) == 6 * STRK, 'half of 4+8');
    assert(game.pass_price(round, player(0), 1) == 5 * STRK / 2, 'half of 5');
    assert(game.lantern_price(round, player(0), 1) == 3 * STRK / 2, 'half of 3');
    let before2 = token.balance_of(player(0));
    as_(player(0));
    game.buy_passes(round, 1);
    assert(before2 - token.balance_of(player(0)) == 5 * STRK / 2, 'paid half');
    let r = game.get_round(round);
    assert(r.pool == 30 * STRK + 9 * STRK + 3 * STRK + 5 * STRK / 2, 'pool grows');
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
    let (game, token) = setup();
    let round = room(game, 10 * STRK, 5, 6);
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
    assert(token.balance_of(player(0)) - b == 15 * STRK, 'entry + passes');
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
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 2, 4);
    join_all(game, round, 3);
    as_(fate());
    game.start_round(round, 'players', 2, 'secret');
}

#[test]
#[should_panic]
fn test_start_round_needs_a_secret_commit() {
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 2, 4);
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
    // fee 10: Mirror 4 then 8, Charm 3 then 6. Views quote past the cap too.
    assert(game.item_price(round, player(0), ITEM_MIRROR, 1) == 4 * STRK, 'mirror 4');
    assert(game.item_price(round, player(0), ITEM_MIRROR, 2) == 12 * STRK, '4+8');
    assert(game.item_price(round, player(0), ITEM_MIRROR, 3) == 28 * STRK, 'quote 4+8+16');
    let before = token.balance_of(player(0));
    game.buy_item(round, ITEM_MIRROR, 2);
    assert(before - token.balance_of(player(0)) == 12 * STRK, 'paid 4+8');
    assert(game.player_stats(round, player(0)).mirrors_bought == 2, 'mirrors bought');
    assert(game.item_price(round, player(0), ITEM_MIRROR, 1) == 16 * STRK, 'next quote 16');
    assert(game.item_price(round, player(0), ITEM_CHARM, 1) == 3 * STRK, 'other kinds unaffected');
    let before2 = token.balance_of(player(0));
    game.buy_item(round, ITEM_CHARM, 1);
    assert(game.item_price(round, player(0), ITEM_CHARM, 1) == 6 * STRK, 'second charm 6');
    game.buy_item(round, ITEM_CHARM, 1);
    assert(before2 - token.balance_of(player(0)) == 9 * STRK, 'paid 3+6');
    assert(game.player_stats(round, player(0)).charms_bought == 2, 'charms bought');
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
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 2, 3);
    join_all(game, round, 3);
    set_block_timestamp(1_000_000 + 3600);
    as_(player(0));
    game.cancel_round(round);
    assert(game.get_round(round).status == STATUS_CANCELLED, 'cancelled');
}

#[test]
#[should_panic]
fn test_lobby_closes_after_grace() {
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 5, 6);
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

// ---------- v2: rooms, live cap, bps prices, caps, treasury ----------

// Fate starts and opens a round that already holds n players.
fn start_and_open(game: ICurseGameDispatcher, round: u64, n: u32) {
    as_(fate());
    game.start_round(round, 'players', n, 'secret');
    let sb = game.get_round(round).setup_block;
    set_block_hash(sb + 1, 'setup hash');
    set_block_number(sb + 11);
    game.open_round(round, 'state0', array![0, 1]);
}

// Ends a playing round (everyone else eliminated) and posts the result.
fn finish(game: ICurseGameDispatcher, round: u64, amounts: Array<u256>) {
    resolve_epoch(game, round, 0, array![1, 2], true);
    as_(fate());
    game.submit_result(round, 'bundle', amounts);
}

#[test]
#[should_panic(expected: ('fee too low', 'ENTRYPOINT_FAILED'))]
fn test_create_rejects_fee_below_min() {
    let (game, _) = setup();
    room(game, 1 * STRK - 1, 2, 4);
}

#[test]
#[should_panic(expected: ('fee too high', 'ENTRYPOINT_FAILED'))]
fn test_create_rejects_fee_above_max() {
    let (game, _) = setup();
    room(game, 100 * STRK + 1, 2, 4);
}

#[test]
#[should_panic(expected: ('min players too low', 'ENTRYPOINT_FAILED'))]
fn test_create_rejects_min_below_floor() {
    let (game, _) = setup();
    room(game, 10 * STRK, 1, 4);
}

#[test]
#[should_panic(expected: ('max players too high', 'ENTRYPOINT_FAILED'))]
fn test_create_rejects_max_above_cap() {
    let (game, _) = setup();
    room(game, 10 * STRK, 2, 11);
}

#[test]
#[should_panic(expected: ('max below min', 'ENTRYPOINT_FAILED'))]
fn test_create_rejects_max_below_min() {
    let (game, _) = setup();
    room(game, 10 * STRK, 5, 4);
}

#[test]
#[should_panic(expected: ('start in the past', 'ENTRYPOINT_FAILED'))]
fn test_create_rejects_start_in_the_past() {
    let (game, _) = setup();
    as_(owner());
    game.create_round(NOW - 1, 10 * STRK, 2, 4);
}

#[test]
#[should_panic(expected: ('start too far ahead', 'ENTRYPOINT_FAILED'))]
fn test_create_rejects_start_past_the_lobby_lead() {
    let (game, _) = setup();
    as_(owner());
    game.create_round(NOW + LEAD + 1, 10 * STRK, 2, 4);
}

#[test]
fn test_create_accepts_the_edges_of_every_bound() {
    let (game, _) = setup();
    as_(owner());
    let a = game.create_round(NOW, 1 * STRK, 2, 2);
    let b = game.create_round(NOW + LEAD, 100 * STRK, 10, 10);
    let ra = game.get_round(a);
    let rb = game.get_round(b);
    assert(ra.entry_fee == 1 * STRK && ra.min_players == 2 && ra.max_players == 2, 'room a');
    assert(rb.entry_fee == 100 * STRK && rb.min_players == 10 && rb.max_players == 10, 'room b');
    assert(rb.start_time == NOW + LEAD, 'start');
    assert(game.round_count() == 2, 'count');
}

#[test]
fn test_anyone_creates_and_auto_joins_as_player_zero() {
    let (game, token) = setup();
    let creator = player(5);
    let before = token.balance_of(creator);
    as_(creator);
    let round = game.create_round(NOW + 600, 20 * STRK, 3, 6);
    let r = game.get_round(round);
    assert(r.status == STATUS_OPEN, 'open');
    assert(r.creator == creator, 'creator');
    assert(r.entry_fee == 20 * STRK, 'fee');
    assert(r.min_players == 3 && r.max_players == 6, 'players');
    assert(r.start_time == NOW + 600, 'start');
    assert(r.player_count == 1, 'auto joined');
    assert(r.pool == 20 * STRK, 'pool');
    assert(game.player_at(round, 0) == creator, 'index 0');
    let st = game.player_stats(round, creator);
    assert(st.index_plus_one == 1 && st.paid == 20 * STRK, 'stats');
    assert(before - token.balance_of(creator) == 20 * STRK, 'fee pulled');
    assert(token.balance_of(game.contract_address) == 20 * STRK, 'escrow');
    assert(game.live_rounds() == 1, 'live');
    // Others join at the room's fee and take the next indexes.
    as_(player(0));
    game.join(round);
    assert(game.player_at(round, 1) == player(0), 'index 1');
    assert(game.get_round(round).pool == 40 * STRK, 'pool 40');
}

#[test]
fn test_round_created_event_carries_the_room() {
    let (game, _) = setup();
    as_(player(5));
    let round = game.create_round(NOW + 60, 7 * STRK, 2, 8);
    match pop_log::<CurseGame::Event>(game.contract_address).unwrap() {
        CurseGame::Event::RoundCreated(e) => {
            assert(e.round == round, 'round');
            assert(e.start_time == NOW + 60, 'start');
            assert(e.creator == player(5), 'creator');
            assert(e.entry_fee == 7 * STRK, 'fee');
            assert(e.min_players == 2 && e.max_players == 8, 'players');
        },
        _ => panic!("expected RoundCreated"),
    }
    match pop_log::<CurseGame::Event>(game.contract_address).unwrap() {
        CurseGame::Event::Joined(e) => {
            assert(e.round == round && e.player == player(5) && e.index == 0, 'joined');
        },
        _ => panic!("expected Joined"),
    }
}

#[test]
#[should_panic(expected: ('already joined', 'ENTRYPOINT_FAILED'))]
fn test_creator_cannot_join_twice() {
    let (game, _) = setup();
    as_(player(5));
    let round = game.create_round(NOW, 10 * STRK, 2, 4);
    game.join(round);
}

#[test]
#[should_panic]
fn test_creator_must_approve_the_fee() {
    let (game, _) = setup();
    as_(addr('unfunded'));
    game.create_round(NOW, 10 * STRK, 2, 4);
}

#[test]
fn test_owner_and_fate_create_without_joining() {
    let (game, token) = setup();
    as_(owner());
    let a = game.create_round(NOW, 10 * STRK, 2, 4);
    as_(fate());
    let b = game.create_round(NOW, 10 * STRK, 2, 4);
    let ra = game.get_round(a);
    let rb = game.get_round(b);
    assert(ra.player_count == 0 && ra.pool == 0 && ra.creator == owner(), 'owner room');
    assert(rb.player_count == 0 && rb.pool == 0 && rb.creator == fate(), 'fate room');
    assert(token.balance_of(game.contract_address) == 0, 'no escrow');
    assert(game.player_stats(a, owner()).index_plus_one == 0, 'owner not a player');
    assert(game.player_stats(b, fate()).index_plus_one == 0, 'fate not a player');
    assert(game.live_rounds() == 2, 'live 2');
}

#[test]
#[should_panic(expected: ('too many live rounds', 'ENTRYPOINT_FAILED'))]
fn test_create_past_the_live_cap_panics() {
    let (game, _) = setup();
    room(game, 10 * STRK, 2, 4);
    as_(player(5));
    game.create_round(NOW, 10 * STRK, 2, 4);
    room(game, 10 * STRK, 2, 4);
    assert(game.live_rounds() == MAX_LIVE, 'at cap');
    as_(player(6));
    game.create_round(NOW, 10 * STRK, 2, 4);
}

#[test]
fn test_house_rooms_ignore_the_live_cap() {
    let (game, _) = setup();
    as_(player(5));
    game.create_round(NOW, 10 * STRK, 2, 4);
    as_(player(6));
    game.create_round(NOW, 10 * STRK, 2, 4);
    as_(player(7));
    game.create_round(NOW, 10 * STRK, 2, 4);
    assert(game.live_rounds() == MAX_LIVE, 'players fill the cap');
    room(game, 10 * STRK, 2, 4);
    as_(fate());
    game.create_round(NOW, 10 * STRK, 2, 4);
    assert(game.live_rounds() == MAX_LIVE + 2, 'house still opens rooms');
}

#[test]
#[should_panic(expected: ('you already have a live room', 'ENTRYPOINT_FAILED'))]
fn test_one_live_room_per_creator() {
    let (game, _) = setup();
    as_(player(5));
    game.create_round(NOW, 10 * STRK, 2, 4);
    game.create_round(NOW, 10 * STRK, 2, 4);
}

#[test]
fn test_creator_may_open_a_new_room_once_the_old_one_leaves_play() {
    let (game, _) = setup();
    as_(player(5));
    let a = game.create_round(NOW + 600, 10 * STRK, 2, 4);
    game.cancel_round(a);
    let b = game.create_round(NOW + 600, 10 * STRK, 2, 4);
    assert(game.get_round(b).creator == player(5), 'second room');
    assert(game.live_rounds() == 1, 'one live');
}

#[test]
fn test_submit_result_frees_a_slot() {
    let (game, _, round) = playing_round(3);
    room(game, 10 * STRK, 2, 4);
    room(game, 10 * STRK, 2, 4);
    assert(game.live_rounds() == 3, 'full');
    finish(game, round, array![27 * STRK, 0, 0]);
    assert(game.live_rounds() == 2, 'slot freed');
    room(game, 10 * STRK, 2, 4);
    assert(game.live_rounds() == 3, 'slot reused');
}

#[test]
fn test_cancel_frees_a_slot_from_open_starting_and_playing() {
    let (game, _) = setup();
    // OPEN, cancelled by the owner
    let a = room(game, 10 * STRK, 2, 4);
    // STARTING, cancelled by the owner
    let b = room(game, 10 * STRK, 2, 3);
    join_all(game, b, 3);
    as_(fate());
    game.start_round(b, 'players', 3, 'secret');
    assert(game.live_rounds() == 2, 'two live');
    as_(owner());
    game.cancel_round(a);
    assert(game.live_rounds() == 1, 'open cancel frees');
    game.cancel_round(b);
    assert(game.live_rounds() == 0, 'starting cancel frees');
    // PLAYING, cancelled by anyone after a stall
    let c = room(game, 10 * STRK, 2, 3);
    join_all(game, c, 3);
    start_and_open(game, c, 3);
    assert(game.get_round(c).status == STATUS_PLAYING, 'playing');
    assert(game.live_rounds() == 1, 'one live');
    let later = game.get_round(c).last_progress + 86400;
    set_block_timestamp(later);
    as_(player(4));
    game.cancel_round(c);
    assert(game.live_rounds() == 0, 'playing cancel frees');
    // A cancelled round cannot be cancelled (or counted) again.
    as_(owner());
    game.create_round(later, 10 * STRK, 2, 4);
    assert(game.live_rounds() == 1, 'new room');
}

#[test]
#[should_panic(expected: ('cannot cancel', 'ENTRYPOINT_FAILED'))]
fn test_cancelled_round_cannot_be_cancelled_again() {
    let (game, _) = setup();
    let a = room(game, 10 * STRK, 2, 4);
    as_(owner());
    game.cancel_round(a);
    game.cancel_round(a);
}

#[test]
fn test_freeze_then_resolve_does_not_double_decrement() {
    let (game, _, round) = playing_round(3);
    room(game, 10 * STRK, 2, 4);
    assert(game.live_rounds() == 2, 'two live');
    finish(game, round, array![27 * STRK, 0, 0]);
    assert(game.live_rounds() == 1, 'left play once');
    as_(owner());
    game.freeze_round(round);
    assert(game.live_rounds() == 1, 'freeze keeps');
    game.resolve_round(round, 'bundle2', array![0, 27 * STRK, 0]);
    assert(game.live_rounds() == 1, 'resolve keeps');
}

#[test]
fn test_freeze_then_cancel_does_not_double_decrement() {
    let (game, _, round) = playing_round(3);
    room(game, 10 * STRK, 2, 4);
    finish(game, round, array![27 * STRK, 0, 0]);
    assert(game.live_rounds() == 1, 'left play once');
    as_(owner());
    game.freeze_round(round);
    set_block_timestamp(game.get_round(round).last_progress + 3600);
    as_(player(2));
    game.cancel_round(round);
    assert(game.get_round(round).status == STATUS_CANCELLED, 'cancelled');
    assert(game.live_rounds() == 1, 'frozen cancel keeps');
}

#[test]
fn test_creator_cancels_own_room_while_alone() {
    let (game, token) = setup();
    let creator = player(5);
    let before = token.balance_of(creator);
    as_(creator);
    let round = game.create_round(NOW + 600, 10 * STRK, 2, 4);
    game.cancel_round(round);
    assert(game.get_round(round).status == STATUS_CANCELLED, 'cancelled');
    assert(game.live_rounds() == 0, 'slot freed');
    game.claim_refund(round);
    assert(token.balance_of(creator) == before, 'fee back');
}

#[test]
#[should_panic(expected: ('cannot cancel', 'ENTRYPOINT_FAILED'))]
fn test_creator_cannot_cancel_once_others_join() {
    let (game, _) = setup();
    as_(player(5));
    let round = game.create_round(NOW + 600, 10 * STRK, 2, 4);
    as_(player(0));
    game.join(round);
    as_(player(5));
    game.cancel_round(round);
}

#[test]
#[should_panic(expected: ('cannot cancel', 'ENTRYPOINT_FAILED'))]
fn test_stranger_cannot_cancel_an_open_room_early() {
    let (game, _) = setup();
    as_(player(5));
    let round = game.create_round(NOW + 600, 10 * STRK, 2, 4);
    as_(player(0));
    game.cancel_round(round);
}

#[test]
#[should_panic(expected: ('cannot cancel', 'ENTRYPOINT_FAILED'))]
fn test_fate_room_with_one_player_is_not_fates_to_cancel() {
    let (game, _) = setup();
    as_(fate());
    let round = game.create_round(NOW + 600, 10 * STRK, 2, 4);
    as_(player(0));
    game.join(round);
    as_(fate());
    game.cancel_round(round);
}

#[test]
fn test_prices_use_one_division_at_the_end() {
    let (game, _) = setup();
    // Per-unit rounding would give 5 STRK + 1; the single division gives + 2.
    let a = room(game, 10 * STRK + 4, 2, 4);
    assert(game.pass_price(a, player(0), 2) == 5 * STRK + 2, 'pass rounding');
    let b = room(game, 10 * STRK + 3, 2, 4);
    // fee * 3000 * (2^2 - 1) / 10000 = 0.9 fee
    assert(game.item_price(b, player(0), ITEM_CHARM, 2) == 9 * STRK + 2, 'charm rounding');
    // fee * 3000 * 3 / 10000
    assert(game.lantern_price(b, player(0), 3) == 9 * STRK + 2, 'lantern rounding');
}

#[test]
fn test_two_rooms_with_different_fees_quote_proportional_prices() {
    let (game, token) = setup();
    let a = room(game, 10 * STRK, 2, 3);
    let b = room(game, 50 * STRK, 2, 3);
    let p = player(0);
    assert(game.pass_price(a, p, 2) == 5 * STRK, 'a pass');
    assert(game.pass_price(b, p, 2) == 25 * STRK, 'b pass');
    assert(game.lantern_price(a, p, 1) == 3 * STRK, 'a lantern');
    assert(game.lantern_price(b, p, 1) == 15 * STRK, 'b lantern');
    assert(game.item_price(a, p, ITEM_CHARM, 2) == 9 * STRK, 'a charm');
    assert(game.item_price(b, p, ITEM_CHARM, 2) == 45 * STRK, 'b charm');
    assert(game.item_price(a, p, ITEM_MIRROR, 1) == 4 * STRK, 'a mirror');
    assert(game.item_price(b, p, ITEM_MIRROR, 1) == 20 * STRK, 'b mirror');
    // Joining and buying pull the room's own amounts.
    join_all(game, b, 3);
    assert(game.get_round(b).pool == 150 * STRK, 'b pool');
    assert(game.player_stats(b, p).paid == 50 * STRK, 'b entry');
    start_and_open(game, b, 3);
    let before = token.balance_of(p);
    as_(p);
    game.buy_passes(b, 2);
    game.buy_lanterns(b, 1);
    game.buy_item(b, ITEM_MIRROR, 2);
    assert(before - token.balance_of(p) == 25 * STRK + 15 * STRK + 60 * STRK, 'b purchases');
}

#[test]
#[should_panic(expected: ('item limit', 'ENTRYPOINT_FAILED'))]
fn test_third_charm_panics() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.buy_item(round, ITEM_CHARM, 2);
    game.buy_item(round, ITEM_CHARM, 1);
}

#[test]
#[should_panic(expected: ('item limit', 'ENTRYPOINT_FAILED'))]
fn test_third_mirror_panics() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.buy_item(round, ITEM_MIRROR, 1);
    game.buy_item(round, ITEM_MIRROR, 2);
}

#[test]
#[should_panic(expected: ('lantern limit', 'ENTRYPOINT_FAILED'))]
fn test_fourth_lantern_panics() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.buy_lanterns(round, 3);
    game.buy_lanterns(round, 1);
}

#[test]
fn test_caps_are_per_player() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.buy_item(round, ITEM_CHARM, 2);
    game.buy_item(round, ITEM_MIRROR, 2);
    game.buy_lanterns(round, 3);
    game.buy_passes(round, 5);
    as_(player(1));
    game.buy_item(round, ITEM_CHARM, 2);
    game.buy_item(round, ITEM_MIRROR, 2);
    game.buy_lanterns(round, 3);
    let st = game.player_stats(round, player(1));
    assert(st.charms_bought == 2 && st.mirrors_bought == 2 && st.lanterns_bought == 3, 'player 1 caps');
}

#[test]
#[should_panic(expected: ('unknown item', 'ENTRYPOINT_FAILED'))]
fn test_buy_item_three_rejected() {
    let (game, _, round) = playing_round(3);
    as_(player(0));
    game.buy_item(round, 3, 1);
}

#[test]
#[should_panic]
fn test_item_price_three_rejected() {
    let (game, _, round) = playing_round(3);
    game.item_price(round, player(0), 3, 1);
}

#[test]
fn test_set_treasury_redirects_claims() {
    let (game, token, round) = playing_round(3);
    finish(game, round, array![20 * STRK, 5 * STRK, 2 * STRK]);
    as_(owner());
    game.set_treasury(addr('new treasury'));
    assert(game.get_config().treasury == addr('new treasury'), 'stored');
    set_block_timestamp(game.get_round(round).finalize_after);
    as_(player(1));
    game.claim_treasury(round);
    assert(token.balance_of(addr('new treasury')) == 3 * STRK, 'new treasury paid');
    assert(token.balance_of(treasury()) == 0, 'old treasury unpaid');
}

#[test]
#[should_panic(expected: ('only owner', 'ENTRYPOINT_FAILED'))]
fn test_set_treasury_only_owner() {
    let (game, _) = setup();
    as_(player(0));
    game.set_treasury(player(0));
}

#[test]
#[should_panic(expected: ('only owner', 'ENTRYPOINT_FAILED'))]
fn test_set_treasury_not_fate() {
    let (game, _) = setup();
    as_(fate());
    game.set_treasury(fate());
}

#[test]
#[should_panic(expected: ('zero treasury', 'ENTRYPOINT_FAILED'))]
fn test_set_treasury_rejects_zero() {
    let (game, _) = setup();
    as_(owner());
    game.set_treasury(addr(0));
}

#[test]
#[should_panic(expected: ('not enough players', 'ENTRYPOINT_FAILED'))]
fn test_start_round_needs_the_room_minimum() {
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 4, 6);
    join_all(game, round, 3);
    as_(fate());
    game.start_round(round, 'players', 3, 'secret');
}

#[test]
fn test_start_round_early_when_the_room_is_full() {
    let (game, _) = setup();
    as_(owner());
    let round = game.create_round(NOW + 600, 10 * STRK, 2, 3);
    join_all(game, round, 3);
    as_(fate());
    game.start_round(round, 'players', 3, 'secret');
    assert(game.get_round(round).status == STATUS_STARTING, 'started early');
}

#[test]
#[should_panic(expected: ('too early', 'ENTRYPOINT_FAILED'))]
fn test_start_round_waits_when_the_room_is_not_full() {
    let (game, _) = setup();
    as_(owner());
    let round = game.create_round(NOW + 600, 10 * STRK, 2, 4);
    join_all(game, round, 3);
    as_(fate());
    game.start_round(round, 'players', 3, 'secret');
}

#[test]
#[should_panic(expected: ('round full', 'ENTRYPOINT_FAILED'))]
fn test_join_respects_the_room_maximum() {
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 2, 3);
    join_all(game, round, 4);
}

#[test]
fn test_start_round_at_the_room_minimum_after_start_time() {
    let (game, _) = setup();
    let round = room(game, 10 * STRK, 4, 8);
    join_all(game, round, 4);
    as_(fate());
    game.start_round(round, 'players', 4, 'secret');
    assert(game.get_round(round).status == STATUS_STARTING, 'starting');
}

// Constructor bounds: every guard rejects a bad Config.
fn bad_deploy(cfg: Config) {
    deploy_game(cfg);
}

#[test]
#[should_panic]
fn test_constructor_rejects_floor_below_two() {
    let t = deploy_token();
    let mut cfg = base_config(t);
    cfg.min_players_floor = 1;
    bad_deploy(cfg);
}

#[test]
#[should_panic]
fn test_constructor_rejects_cap_below_floor() {
    let t = deploy_token();
    let mut cfg = base_config(t);
    cfg.max_players_cap = 1;
    bad_deploy(cfg);
}

#[test]
#[should_panic]
fn test_constructor_rejects_zero_min_fee() {
    let t = deploy_token();
    let mut cfg = base_config(t);
    cfg.min_entry_fee = 0;
    bad_deploy(cfg);
}

#[test]
#[should_panic]
fn test_constructor_rejects_max_fee_below_min() {
    let t = deploy_token();
    let mut cfg = base_config(t);
    cfg.max_entry_fee = cfg.min_entry_fee - 1;
    bad_deploy(cfg);
}

#[test]
#[should_panic]
fn test_constructor_rejects_zero_lobby_lead() {
    let t = deploy_token();
    let mut cfg = base_config(t);
    cfg.max_lobby_lead = 0;
    bad_deploy(cfg);
}

#[test]
#[should_panic]
fn test_constructor_rejects_zero_cancel_grace() {
    let t = deploy_token();
    let mut cfg = base_config(t);
    cfg.cancel_grace = 0;
    bad_deploy(cfg);
}

// ---------- room bounds (set_room_bounds) ----------

// Mainnet launch bounds: 50 to 100 STRK, 4 to 12 players, players may not open rooms.
fn launch_bounds(game: ICurseGameDispatcher, live: u32) {
    as_(owner());
    game.set_room_bounds(50 * STRK, 100 * STRK, 4, 12, live, LEAD, 43200);
}

#[test]
fn test_room_bounds_apply_to_new_rooms_only() {
    let (game, _) = setup();
    as_(player(0));
    let old = game.create_round(NOW + 600, 10 * STRK, 2, 8);
    launch_bounds(game, 3);
    let cfg = game.get_config();
    assert(cfg.min_entry_fee == 50 * STRK && cfg.max_entry_fee == 100 * STRK, 'fees stored');
    assert(cfg.min_players_floor == 4 && cfg.max_players_cap == 12, 'players stored');
    assert(cfg.max_live_rounds == 3 && cfg.max_lobby_lead == LEAD && cfg.challenge_seconds == 43200, 'rest stored');
    // The room opened before keeps its own fee and size, and still takes players.
    as_(player(1));
    game.join(old);
    let r = game.get_round(old);
    assert(r.entry_fee == 10 * STRK && r.min_players == 2 && r.max_players == 8, 'old room unchanged');
    assert(r.player_count == 2 && r.pool == 20 * STRK, 'old room joined at its fee');
    // A new room must fit the new bounds.
    as_(player(2));
    let fresh = game.create_round(NOW + 600, 50 * STRK, 4, 12);
    assert(game.get_round(fresh).entry_fee == 50 * STRK, 'new room at the new floor');
}

#[test]
fn test_room_bounds_emit_an_event() {
    let (game, _) = setup();
    launch_bounds(game, 0);
    match pop_log::<CurseGame::Event>(game.contract_address).unwrap() {
        CurseGame::Event::RoomBoundsSet(e) => {
            assert(e.min_entry_fee == 50 * STRK && e.max_entry_fee == 100 * STRK, 'fees');
            assert(e.min_players_floor == 4 && e.max_players_cap == 12, 'players');
            assert(e.max_live_rounds == 0 && e.max_lobby_lead == LEAD && e.challenge_seconds == 43200, 'rest');
        },
        _ => panic!("expected RoomBoundsSet"),
    }
}

#[test]
#[should_panic(expected: ('fee too low', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_raise_the_fee_floor() {
    let (game, _) = setup();
    launch_bounds(game, 3);
    as_(player(2));
    game.create_round(NOW + 600, 10 * STRK, 4, 12);
}

#[test]
#[should_panic(expected: ('max players too high', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_lower_the_player_cap() {
    let (game, _) = setup();
    launch_bounds(game, 3);
    as_(player(2));
    game.create_round(NOW + 600, 50 * STRK, 4, 13);
}

#[test]
#[should_panic(expected: ('too many live rounds', 'ENTRYPOINT_FAILED'))]
fn test_zero_live_rounds_stops_player_rooms() {
    let (game, _) = setup();
    launch_bounds(game, 0);
    as_(player(2));
    game.create_round(NOW + 600, 50 * STRK, 4, 12);
}

#[test]
fn test_zero_live_rounds_still_lets_the_house_open_rooms() {
    let (game, _) = setup();
    launch_bounds(game, 0);
    let a = room(game, 50 * STRK, 4, 12);
    as_(fate());
    let b = game.create_round(NOW + 600, 100 * STRK, 4, 12);
    assert(game.get_round(a).status == STATUS_OPEN && game.get_round(b).status == STATUS_OPEN, 'house rooms open');
    assert(game.live_rounds() == 2, 'counted');
    // Players can still join a house room.
    as_(player(0));
    game.join(a);
    assert(game.get_round(a).player_count == 1, 'player joined');
}

#[test]
fn test_constructor_accepts_zero_live_rounds() {
    let token_addr = deploy_token();
    let mut cfg = base_config(token_addr);
    cfg.max_live_rounds = 0;
    let game = ICurseGameDispatcher { contract_address: deploy_game(cfg) };
    assert(game.get_config().max_live_rounds == 0, 'stored');
    as_(owner());
    game.create_round(NOW, 10 * STRK, 2, 4);
    assert(game.live_rounds() == 1, 'house room');
}

#[test]
fn test_new_challenge_window_applies_to_later_results() {
    let (game, _, round) = playing_round(3);
    as_(owner());
    game.set_room_bounds(1 * STRK, 100 * STRK, 2, 10, MAX_LIVE, LEAD, 600);
    set_block_timestamp(NOW + 5000);
    finish(game, round, array![20 * STRK, 5 * STRK, 2 * STRK]);
    assert(game.get_round(round).finalize_after == NOW + 5000 + 600, 'new window');
}

#[test]
#[should_panic(expected: ('only owner', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_only_owner() {
    let (game, _) = setup();
    as_(player(0));
    game.set_room_bounds(1 * STRK, 100 * STRK, 2, 10, 0, LEAD, 600);
}

#[test]
#[should_panic(expected: ('only owner', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_not_fate() {
    let (game, _) = setup();
    as_(fate());
    game.set_room_bounds(1 * STRK, 100 * STRK, 2, 10, 0, LEAD, 600);
}

#[test]
#[should_panic(expected: ('min entry fee', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_reject_zero_fee() {
    let (game, _) = setup();
    as_(owner());
    game.set_room_bounds(0, 100 * STRK, 2, 10, 0, LEAD, 600);
}

#[test]
#[should_panic(expected: ('max entry fee', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_reject_max_fee_below_min() {
    let (game, _) = setup();
    as_(owner());
    game.set_room_bounds(50 * STRK, 49 * STRK, 2, 10, 0, LEAD, 600);
}

#[test]
#[should_panic(expected: ('players floor', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_reject_floor_below_two() {
    let (game, _) = setup();
    as_(owner());
    game.set_room_bounds(1 * STRK, 100 * STRK, 1, 10, 0, LEAD, 600);
}

#[test]
#[should_panic(expected: ('players cap', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_reject_cap_below_floor() {
    let (game, _) = setup();
    as_(owner());
    game.set_room_bounds(1 * STRK, 100 * STRK, 6, 5, 0, LEAD, 600);
}

#[test]
#[should_panic(expected: ('max lobby lead', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_reject_zero_lead() {
    let (game, _) = setup();
    as_(owner());
    game.set_room_bounds(1 * STRK, 100 * STRK, 2, 10, 0, 0, 600);
}

#[test]
#[should_panic(expected: ('timeouts', 'ENTRYPOINT_FAILED'))]
fn test_room_bounds_reject_zero_challenge() {
    let (game, _) = setup();
    as_(owner());
    game.set_room_bounds(1 * STRK, 100 * STRK, 2, 10, 0, LEAD, 0);
}

// ---------- Antidote forfeit is decided by the bidder's state when reveals close ----------

// player(0) seals 7 STRK with a 20 STRK deposit and never reveals; player(1) reveals 9 and wins.
fn auction_with_a_silent_bidder(game: ICurseGameDispatcher, round: u64) -> u64 {
    let open = game.get_round(round).open_time;
    set_block_timestamp(open + 13 * 3600);
    as_(player(0));
    game.antidote_commit(round, bid_hash(7 * STRK, 's0', player(0)), 20 * STRK);
    as_(player(1));
    game.antidote_commit(round, bid_hash(9 * STRK, 's1', player(1)), 15 * STRK);
    open
}

#[test]
fn test_silent_bidder_taken_after_reveals_still_forfeits() {
    let (game, token, round) = playing_round(3);
    let open = auction_with_a_silent_bidder(game, round);
    set_block_timestamp(open + 18 * 3600 + 5);
    as_(player(1));
    game.antidote_reveal(round, 9 * STRK, 's1');
    set_block_timestamp(open + 19 * 3600);
    game.antidote_settle(round);
    // Waiting until taken does not dodge the forfeit any more.
    resolve_epoch(game, round, 1, array![0], false);
    assert(game.player_stats(round, player(0)).eliminated_at == open + 19 * 3600, 'time of death');
    let b = token.balance_of(player(0));
    as_(player(0));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(0)) - b == 18 * STRK, '90% back');
    assert(game.forfeits() == 2 * STRK, 'forfeit kept');
}

#[test]
fn test_silent_bidder_taken_during_reveals_is_excused() {
    let (game, token, round) = playing_round(3);
    let open = auction_with_a_silent_bidder(game, round);
    set_block_timestamp(open + 18 * 3600 + 5);
    // Taken while the reveal phase is still open: they can no longer reveal.
    resolve_epoch(game, round, 0, array![0], false);
    as_(player(1));
    game.antidote_reveal(round, 9 * STRK, 's1');
    set_block_timestamp(open + 19 * 3600);
    game.antidote_settle(round);
    let b = token.balance_of(player(0));
    as_(player(0));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(0)) - b == 20 * STRK, 'all back');
    assert(game.forfeits() == 0, 'no forfeit');
}

#[test]
fn test_cancel_after_settle_does_not_waive_the_forfeit() {
    let (game, token, round) = playing_round(3);
    let open = auction_with_a_silent_bidder(game, round);
    set_block_timestamp(open + 18 * 3600 + 5);
    as_(player(1));
    game.antidote_reveal(round, 9 * STRK, 's1');
    set_block_timestamp(open + 19 * 3600);
    game.antidote_settle(round);
    // Fate stalls and the round is cancelled; the silent bidder withdraws only now.
    set_block_timestamp(open + 19 * 3600 + 86400);
    as_(player(2));
    game.cancel_round(round);
    let b = token.balance_of(player(0));
    as_(player(0));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(0)) - b == 18 * STRK, '90% back');
    assert(game.forfeits() == 2 * STRK, 'forfeit kept');
}

#[test]
fn test_cancel_before_settle_refunds_every_deposit() {
    let (game, token, round) = playing_round(3);
    let open = auction_with_a_silent_bidder(game, round);
    // Fate stalls before the auction settles: no real auction, every deposit comes back.
    set_block_timestamp(open + 13 * 3600 + 86400);
    as_(player(2));
    game.cancel_round(round);
    let b = token.balance_of(player(0));
    as_(player(0));
    game.antidote_withdraw(round);
    assert(token.balance_of(player(0)) - b == 20 * STRK, 'all back');
    assert(game.forfeits() == 0, 'no forfeit');
}
