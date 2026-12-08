// The Curse: escrow, purchases, epoch commitments, on-chain randomness,
// Antidote sealed-bid auction and payouts. The secret game state lives with
// the Fate operator; this contract makes Fate accountable:
//   1. Fate commits the hash of each epoch's actions BEFORE the randomness exists.
//   2. Randomness = poseidon(hash of the block right after the commit, round, epoch),
//      readable only 11 blocks later, so nobody (Fate included) can choose it.
//   3. Fate posts the hash of the next state and the public At Risk list.
//   Every secret draw also mixes in a round secret that Fate commits to in
//   start_round, before the setup block exists, so nobody can rebuild the
//   holders or cards from public randomness and Fate cannot choose them.
//   4. At the end Fate posts the payouts and the hash of a full reveal bundle;
//      payouts unlock only after a challenge window.

use starknet::ContractAddress;

pub const STATUS_NONE: u8 = 0;
pub const STATUS_OPEN: u8 = 1;
pub const STATUS_STARTING: u8 = 2;
pub const STATUS_PLAYING: u8 = 3;
pub const STATUS_RESULT: u8 = 4;
pub const STATUS_FROZEN: u8 = 5;
pub const STATUS_CANCELLED: u8 = 6;

// Item ids. Id 3 (the old Smoke) is gone and rejected everywhere.
pub const ITEM_CHARM: u8 = 1;
pub const ITEM_MIRROR: u8 = 2;

pub const KIND_PASS: u8 = 0;
pub const KIND_LANTERN: u8 = 4;

pub const BPS_DENOM: u256 = 10000;
// Rooms one creator may have in play at once (the owner and Fate are exempt).
pub const MAX_LIVE_PER_CREATOR: u32 = 1;

// Global rules. Every room (round) picks its own entry fee and player range
// inside the bounds below; shop prices are basis points of the room's fee.
#[derive(Copy, Drop, Serde, starknet::Store)]
pub struct Config {
    pub owner: ContractAddress,
    pub fate: ContractAddress,
    pub token: ContractAddress,
    pub treasury: ContractAddress,
    pub min_entry_fee: u256,
    pub max_entry_fee: u256,
    pub min_players_floor: u32,
    pub max_players_cap: u32,
    pub max_live_rounds: u32,
    pub max_lobby_lead: u64, // start_time may be at most this many seconds ahead
    pub pass_bps: u32, // first pass, in bps of the room fee
    pub pass_step_bps: u32, // each further pass costs this much more
    pub lantern_bps: u32, // flat per lantern
    pub charm_bps: u32, // doubles per Charm bought
    pub mirror_bps: u32, // doubles per Mirror bought
    pub max_pass_purchases: u32,
    pub max_lanterns: u32,
    pub max_charms: u32,
    pub max_mirrors: u32,
    pub treasury_bps: u32,
    pub challenge_seconds: u64,
    pub cancel_grace: u64,
    pub stall_timeout: u64,
    pub antidote_commit_start: u64,
    pub antidote_commit_end: u64,
    pub antidote_reveal_end: u64,
    pub randomness_delay: u64,
}

#[derive(Copy, Drop, Serde, starknet::Store)]
pub struct Round {
    pub status: u8,
    pub start_time: u64,
    pub player_count: u32,
    pub pool: u256,
    pub setup_block: u64,
    pub players_hash: felt252,
    pub seed: felt252,
    pub open_time: u64,
    pub open_epoch: u32,
    pub committed: bool,
    pub night_market: bool,
    pub last_progress: u64,
    pub result_hash: felt252,
    pub finalize_after: u64,
    pub payout_total: u256,
    pub treasury_claimed: bool,
    pub antidote_high: u256,
    pub antidote_winner: ContractAddress,
    pub antidote_settled: bool,
    pub secret_commit: felt252,
    pub purchase_count: u32, // every Purchased and AntidoteWon event, numbered from 0
    pub game_over: bool, // set by the last finalize_epoch; the shop closes
    pub antidote_void: bool, // auction cancelled (game over or winner dead): all deposits refunded
    // Room settings, appended so earlier field offsets stay put.
    pub entry_fee: u256,
    pub min_players: u32,
    pub max_players: u32,
    pub creator: ContractAddress,
}

#[derive(Copy, Drop, Serde, starknet::Store)]
pub struct EpochInfo {
    pub actions_hash: felt252,
    pub commit_block: u64,
    pub randomness: felt252,
    pub state_hash: felt252,
    pub finalized: bool,
}

#[derive(Copy, Drop, Serde, starknet::Store)]
pub struct PlayerStats {
    pub index_plus_one: u32,
    pub eliminated: bool,
    pub passes_bought: u32,
    pub lanterns_bought: u32,
    pub paid: u256,
    pub payout: u256,
    pub claimed: bool,
    pub antidote_bid_hash: felt252,
    pub antidote_deposit: u256,
    pub antidote_bid: u256,
    pub antidote_withdrawn: bool,
    pub charms_bought: u32,
    pub mirrors_bought: u32,
    pub eliminated_at: u64, // block time of the elimination, 0 while alive
}

#[starknet::interface]
pub trait ICurseGame<TState> {
    // anyone (a creator who is not owner or Fate joins as player 0 and pays the fee)
    fn create_round(ref self: TState, start_time: u64, entry_fee: u256, min_players: u32, max_players: u32) -> u64;
    // owner
    fn set_fate(ref self: TState, fate: ContractAddress);
    fn set_treasury(ref self: TState, treasury: ContractAddress);
    fn set_room_bounds(
        ref self: TState,
        min_entry_fee: u256,
        max_entry_fee: u256,
        min_players_floor: u32,
        max_players_cap: u32,
        max_live_rounds: u32,
        max_lobby_lead: u64,
        challenge_seconds: u64,
    );
    fn freeze_round(ref self: TState, round: u64);
    fn resolve_round(ref self: TState, round: u64, bundle_hash: felt252, amounts: Array<u256>);
    // players
    fn join(ref self: TState, round: u64);
    fn buy_passes(ref self: TState, round: u64, qty: u32);
    fn buy_lanterns(ref self: TState, round: u64, qty: u32);
    fn buy_item(ref self: TState, round: u64, item: u8, qty: u32);
    fn antidote_commit(ref self: TState, round: u64, bid_hash: felt252, deposit: u256);
    fn antidote_reveal(ref self: TState, round: u64, bid: u256, salt: felt252);
    fn antidote_settle(ref self: TState, round: u64);
    fn antidote_withdraw(ref self: TState, round: u64);
    fn claim(ref self: TState, round: u64);
    fn claim_refund(ref self: TState, round: u64);
    fn cancel_round(ref self: TState, round: u64);
    fn flag_round(ref self: TState, round: u64, reason: felt252);
    fn claim_forfeits(ref self: TState);
    // Fate
    fn start_round(ref self: TState, round: u64, players_hash: felt252, player_count: u32, secret_commit: felt252);
    fn open_round(ref self: TState, round: u64, state_hash: felt252, risk_list: Array<u32>);
    fn commit_epoch(ref self: TState, round: u64, epoch: u32, actions_hash: felt252, purchase_count: u32);
    fn finalize_epoch(
        ref self: TState,
        round: u64,
        epoch: u32,
        state_hash: felt252,
        risk_list: Array<u32>,
        eliminated: Array<u32>,
        night_market: bool,
        game_over: bool,
    );
    fn reveal_randomness(ref self: TState, round: u64, epoch: u32) -> felt252;
    fn submit_result(ref self: TState, round: u64, bundle_hash: felt252, amounts: Array<u256>);
    fn claim_treasury(ref self: TState, round: u64);
    // views
    fn get_config(self: @TState) -> Config;
    fn round_count(self: @TState) -> u64;
    fn get_round(self: @TState, round: u64) -> Round;
    fn get_epoch(self: @TState, round: u64, epoch: u32) -> EpochInfo;
    fn player_at(self: @TState, round: u64, index: u32) -> ContractAddress;
    fn player_stats(self: @TState, round: u64, player: ContractAddress) -> PlayerStats;
    fn pass_price(self: @TState, round: u64, player: ContractAddress, qty: u32) -> u256;
    fn lantern_price(self: @TState, round: u64, player: ContractAddress, qty: u32) -> u256;
    fn item_price(self: @TState, round: u64, player: ContractAddress, item: u8, qty: u32) -> u256;
    fn forfeits(self: @TState) -> u256;
    fn live_rounds(self: @TState) -> u32;
}

#[starknet::contract]
pub mod CurseGame {
    use core::num::traits::Zero;
    use core::poseidon::poseidon_hash_span;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePathEntry, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::syscalls::get_block_hash_syscall;
    use starknet::{
        ContractAddress, SyscallResultTrait, get_block_number, get_block_timestamp,
        get_caller_address, get_contract_address,
    };
    use crate::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use super::{
        BPS_DENOM, Config, MAX_LIVE_PER_CREATOR, EpochInfo, ITEM_CHARM, ITEM_MIRROR, KIND_LANTERN, KIND_PASS, PlayerStats,
        Round, STATUS_CANCELLED, STATUS_FROZEN, STATUS_NONE, STATUS_OPEN, STATUS_PLAYING,
        STATUS_RESULT, STATUS_STARTING,
    };

    #[storage]
    struct Storage {
        config: Config,
        rounds_len: u64,
        rounds: Map<u64, Round>,
        epochs: Map<(u64, u32), EpochInfo>,
        players: Map<(u64, u32), ContractAddress>,
        stats: Map<(u64, ContractAddress), PlayerStats>,
        forfeits: u256, // 10% of Antidote deposits never revealed, for the treasury
        // Rounds still in play (OPEN, STARTING or PLAYING). Incremented by
        // create_round, decremented once when a round leaves play: in
        // submit_result, or in cancel_round from OPEN, STARTING or PLAYING.
        live_rounds: u32,
        // The same count per creator, so one wallet cannot hold every room slot.
        creator_live: Map<ContractAddress, u32>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        RoundCreated: RoundCreated,
        Joined: Joined,
        RoundStarting: RoundStarting,
        RoundOpened: RoundOpened,
        Purchased: Purchased,
        EpochCommitted: EpochCommitted,
        EpochFinalized: EpochFinalized,
        AntidoteCommitted: AntidoteCommitted,
        AntidoteRevealed: AntidoteRevealed,
        AntidoteWon: AntidoteWon,
        ResultSubmitted: ResultSubmitted,
        RoundFrozen: RoundFrozen,
        RoomBoundsSet: RoomBoundsSet,
        Flagged: Flagged,
        Claimed: Claimed,
        Cancelled: Cancelled,
        Refunded: Refunded,
    }

    #[derive(Drop, starknet::Event)]
    pub struct RoundCreated {
        #[key] pub round: u64,
        pub start_time: u64,
        pub creator: ContractAddress,
        pub entry_fee: u256,
        pub min_players: u32,
        pub max_players: u32,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Joined { #[key] pub round: u64, pub player: ContractAddress, pub index: u32 }
    #[derive(Drop, starknet::Event)]
    pub struct RoundStarting { #[key] pub round: u64, pub setup_block: u64, pub players_hash: felt252, pub secret_commit: felt252 }
    #[derive(Drop, starknet::Event)]
    pub struct RoundOpened { #[key] pub round: u64, pub seed: felt252, pub state_hash: felt252, pub risk_list: Span<u32> }
    #[derive(Drop, starknet::Event)]
    pub struct Purchased {
        #[key] pub round: u64,
        pub player: ContractAddress,
        pub index: u32,
        pub kind: u8,
        pub qty: u32,
        pub cost: u256,
        pub epoch: u32,
        pub seq: u32,
    }
    #[derive(Drop, starknet::Event)]
    pub struct EpochCommitted { #[key] pub round: u64, pub epoch: u32, pub actions_hash: felt252, pub commit_block: u64 }
    #[derive(Drop, starknet::Event)]
    pub struct EpochFinalized {
        #[key] pub round: u64,
        pub epoch: u32,
        pub randomness: felt252,
        pub state_hash: felt252,
        pub risk_list: Span<u32>,
        pub eliminated: Span<u32>,
        pub night_market: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct AntidoteCommitted { #[key] pub round: u64, pub player: ContractAddress, pub deposit: u256 }
    #[derive(Drop, starknet::Event)]
    pub struct AntidoteRevealed { #[key] pub round: u64, pub player: ContractAddress, pub bid: u256 }
    #[derive(Drop, starknet::Event)]
    pub struct AntidoteWon { #[key] pub round: u64, pub player: ContractAddress, pub index: u32, pub bid: u256, pub epoch: u32, pub seq: u32 }
    #[derive(Drop, starknet::Event)]
    pub struct ResultSubmitted { #[key] pub round: u64, pub bundle_hash: felt252, pub payout_total: u256, pub finalize_after: u64 }
    #[derive(Drop, starknet::Event)]
    pub struct RoundFrozen { #[key] pub round: u64 }
    #[derive(Drop, starknet::Event)]
    pub struct RoomBoundsSet {
        pub min_entry_fee: u256,
        pub max_entry_fee: u256,
        pub min_players_floor: u32,
        pub max_players_cap: u32,
        pub max_live_rounds: u32,
        pub max_lobby_lead: u64,
        pub challenge_seconds: u64,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Flagged { #[key] pub round: u64, pub by: ContractAddress, pub reason: felt252 }
    #[derive(Drop, starknet::Event)]
    pub struct Claimed { #[key] pub round: u64, pub player: ContractAddress, pub amount: u256 }
    #[derive(Drop, starknet::Event)]
    pub struct Cancelled { #[key] pub round: u64 }
    #[derive(Drop, starknet::Event)]
    pub struct Refunded { #[key] pub round: u64, pub player: ContractAddress, pub amount: u256 }

    #[constructor]
    fn constructor(ref self: ContractState, config: Config) {
        assert(config.treasury_bps <= 10000, 'bad treasury bps');
        assert(config.min_players_floor >= 2, 'players floor');
        assert(config.max_players_cap >= config.min_players_floor, 'players cap');
        assert(config.min_entry_fee > 0, 'min entry fee');
        assert(config.max_entry_fee >= config.min_entry_fee, 'max entry fee');
        // max_live_rounds may be 0: then only the owner and Fate open rooms.
        assert(config.max_lobby_lead > 0, 'max lobby lead');
        assert(config.randomness_delay >= 11, 'delay must be >= 11');
        assert(config.antidote_commit_start < config.antidote_commit_end, 'antidote windows');
        assert(config.antidote_commit_end < config.antidote_reveal_end, 'antidote windows');
        assert(
            config.challenge_seconds > 0 && config.cancel_grace > 0 && config.stall_timeout > 0,
            'timeouts',
        );
        self.config.write(config);
    }

    // ---------- internal helpers ----------
    //
    // Storage is read and written field by field. Config and Round each span
    // about thirty slots, and a call pays for every slot it touches, so each
    // function reads and writes only the fields it needs.

    fn only_owner(self: @ContractState) {
        assert(get_caller_address() == self.config.owner.read(), 'only owner');
    }

    fn only_fate(self: @ContractState) {
        assert(get_caller_address() == self.config.fate.read(), 'only fate');
    }

    // The round's status, after checking that the round exists.
    fn round_status(self: @ContractState, round: u64) -> u8 {
        let status = self.rounds.entry(round).status.read();
        assert(status != STATUS_NONE, 'no such round');
        status
    }

    fn token(self: @ContractState) -> IERC20Dispatcher {
        IERC20Dispatcher { contract_address: self.config.token.read() }
    }

    fn pull(self: @ContractState, from: ContractAddress, amount: u256) {
        if amount == 0 {
            return;
        }
        let ok = token(self).transfer_from(from, get_contract_address(), amount);
        assert(ok, 'transfer_from failed');
    }

    fn push(self: @ContractState, to: ContractAddress, amount: u256) {
        if amount == 0 {
            return;
        }
        let ok = token(self).transfer(to, amount);
        assert(ok, 'transfer failed');
    }

    fn pow2(k: u32) -> u256 {
        let mut out: u256 = 1;
        let mut i: u32 = 0;
        while i < k {
            out = out * 2;
            i += 1;
        }
        out
    }

    fn discounted(amount: u256, night_market: bool) -> u256 {
        if night_market {
            amount / 2
        } else {
            amount
        }
    }

    // All prices are basis points of the room fee, with ONE integer division
    // at the end so the server's bigint mirror rounds exactly the same way.

    // Pass n (b already bought) costs fee * (pass_bps + pass_step_bps * b) / 10000.
    // qty passes from b: fee * sum_{j<qty}(pass_bps + pass_step_bps * (b + j)) / 10000.
    fn passes_cost(pass_bps: u32, pass_step_bps: u32, fee: u256, bought: u32, qty: u32) -> u256 {
        let base: u256 = pass_bps.into();
        let step: u256 = pass_step_bps.into();
        let mut bps_sum: u256 = 0;
        let mut j: u32 = 0;
        while j < qty {
            let n: u256 = (bought + j).into();
            bps_sum += base + step * n;
            j += 1;
        }
        fee * bps_sum / BPS_DENOM
    }

    // Lanterns are flat: fee * lantern_bps * qty / 10000.
    fn lanterns_cost(lantern_bps: u32, fee: u256, qty: u32) -> u256 {
        let bps: u256 = lantern_bps.into();
        let q: u256 = qty.into();
        fee * bps * q / BPS_DENOM
    }

    // Charms and Mirrors double per unit of the same kind:
    // fee * bps * (2^(b+qty) - 2^b) / 10000.
    fn items_cost(item_bps: u32, fee: u256, bought: u32, qty: u32) -> u256 {
        let bps: u256 = item_bps.into();
        fee * bps * (pow2(bought + qty) - pow2(bought)) / BPS_DENOM
    }

    fn items_bought(self: @ContractState, round: u64, player: ContractAddress, item: u8) -> u32 {
        let sp = self.stats.entry((round, player));
        if item == ITEM_CHARM {
            sp.charms_bought.read()
        } else if item == ITEM_MIRROR {
            sp.mirrors_bought.read()
        } else {
            panic!("unknown item")
        }
    }

    fn item_cap(self: @ContractState, item: u8) -> u32 {
        if item == ITEM_CHARM {
            self.config.max_charms.read()
        } else if item == ITEM_MIRROR {
            self.config.max_mirrors.read()
        } else {
            panic!("unknown item")
        }
    }

    fn item_bps(self: @ContractState, item: u8) -> u32 {
        if item == ITEM_CHARM {
            self.config.charm_bps.read()
        } else if item == ITEM_MIRROR {
            self.config.mirror_bps.read()
        } else {
            panic!("unknown item")
        }
    }

    // Registers the caller as the next player of a round and pulls the room's
    // entry fee. Used by join and by the creator's auto-join; both callers have
    // already checked that the round is OPEN.
    fn add_player(ref self: ContractState, round: u64, caller: ContractAddress) {
        let rp = self.rounds.entry(round);
        let index = rp.player_count.read();
        assert(index < rp.max_players.read(), 'round full');
        assert(get_block_timestamp() < rp.start_time.read() + self.config.cancel_grace.read(), 'lobby closed');
        let sp = self.stats.entry((round, caller));
        assert(sp.index_plus_one.read() == 0, 'already joined');
        let fee = rp.entry_fee.read();
        sp.index_plus_one.write(index + 1);
        sp.paid.write(fee);
        self.players.write((round, index), caller);
        rp.player_count.write(index + 1);
        rp.pool.write(rp.pool.read() + fee);
        pull(@self, caller, fee);
        self.emit(Joined { round, player: caller, index });
    }

    fn leave_play(ref self: ContractState, creator: ContractAddress) {
        let live = self.live_rounds.read();
        assert(live > 0, 'live rounds underflow');
        self.live_rounds.write(live - 1);
        let mine = self.creator_live.read(creator);
        assert(mine > 0, 'creator rooms underflow');
        self.creator_live.write(creator, mine - 1);
    }

    fn block_randomness(self: @ContractState, round: u64, tag: felt252, after_block: u64) -> felt252 {
        assert(get_block_number() >= after_block + self.config.randomness_delay.read(), 'randomness not ready');
        let h = get_block_hash_syscall(after_block + 1).unwrap_syscall();
        poseidon_hash_span(array![h, round.into(), tag].span())
    }

    // The shop serves a living player while the round plays and no epoch is
    // resolving. Takes the status round_status returned; gives back the caller
    // and their index plus one.
    fn require_live_player(self: @ContractState, round: u64, status: u8) -> (ContractAddress, u32) {
        let rp = self.rounds.entry(round);
        assert(status == STATUS_PLAYING, 'round not playing');
        assert(!rp.game_over.read(), 'game over');
        // While an epoch resolves the shop is shut: every purchase lands in an
        // epoch whose batch Fate has not committed yet.
        assert(!rp.committed.read(), 'epoch resolving, retry');
        let caller = get_caller_address();
        let sp = self.stats.entry((round, caller));
        let index_plus_one = sp.index_plus_one.read();
        assert(index_plus_one != 0, 'not a player');
        assert(!sp.eliminated.read(), 'eliminated');
        (caller, index_plus_one)
    }

    // The caller has already written the item counter it bought.
    fn record_purchase(
        ref self: ContractState, round: u64, caller: ContractAddress, index_plus_one: u32, kind: u8, qty: u32, cost: u256,
    ) {
        let sp = self.stats.entry((round, caller));
        sp.paid.write(sp.paid.read() + cost);
        let rp = self.rounds.entry(round);
        rp.pool.write(rp.pool.read() + cost);
        let seq = rp.purchase_count.read();
        rp.purchase_count.write(seq + 1);
        let epoch = rp.open_epoch.read();
        pull(@self, caller, cost);
        self.emit(Purchased { round, player: caller, index: index_plus_one - 1, kind, qty, cost, epoch, seq });
    }

    fn store_payouts(ref self: ContractState, round: u64, bundle_hash: felt252, amounts: Array<u256>, finalize_after: u64) {
        let rp = self.rounds.entry(round);
        assert(amounts.len() == rp.player_count.read(), 'amounts length');
        let mut total: u256 = 0;
        let mut i: u32 = 0;
        while i < amounts.len() {
            let who = self.players.read((round, i));
            let amount = *amounts.at(i);
            self.stats.entry((round, who)).payout.write(amount);
            total += amount;
            i += 1;
        }
        let max_payout = rp.pool.read() * (10000 - self.config.treasury_bps.read()).into() / 10000;
        assert(total <= max_payout, 'payouts exceed pool share');
        rp.payout_total.write(total);
        rp.result_hash.write(bundle_hash);
        rp.finalize_after.write(finalize_after);
        rp.status.write(STATUS_RESULT);
        self.emit(ResultSubmitted { round, bundle_hash, payout_total: total, finalize_after });
    }

    // Ends the Antidote auction with no winner: every deposit is refunded in full.
    fn void_antidote(ref self: ContractState, round: u64) {
        let rp = self.rounds.entry(round);
        rp.antidote_settled.write(true);
        rp.antidote_void.write(true);
        rp.antidote_winner.write(Zero::zero());
        rp.antidote_high.write(0);
    }

    #[abi(embed_v0)]
    impl CurseGameImpl of super::ICurseGame<ContractState> {
        // ---------- rooms ----------

        // Anyone may open a room inside the Config bounds. A creator who is not
        // the owner or Fate joins it at once as player 0 and pays the fee in the
        // same call (approve the fee first). The owner and Fate create without
        // joining (the server's automatic house room).
        fn create_round(ref self: ContractState, start_time: u64, entry_fee: u256, min_players: u32, max_players: u32) -> u64 {
            let caller = get_caller_address();
            let now = get_block_timestamp();
            assert(entry_fee >= self.config.min_entry_fee.read(), 'fee too low');
            assert(entry_fee <= self.config.max_entry_fee.read(), 'fee too high');
            assert(min_players >= self.config.min_players_floor.read(), 'min players too low');
            assert(max_players >= min_players, 'max below min');
            assert(max_players <= self.config.max_players_cap.read(), 'max players too high');
            assert(start_time >= now, 'start in the past');
            assert(start_time <= now + self.config.max_lobby_lead.read(), 'start too far ahead');
            // The live room cap and the per-creator cap bind players only, so a
            // crowd of player rooms can never lock out the house room.
            let house = caller == self.config.owner.read() || caller == self.config.fate.read();
            let live = self.live_rounds.read();
            let mine = self.creator_live.read(caller);
            if !house {
                assert(live < self.config.max_live_rounds.read(), 'too many live rounds');
                assert(mine < MAX_LIVE_PER_CREATOR, 'you already have a live room');
            }
            self.live_rounds.write(live + 1);
            self.creator_live.write(caller, mine + 1);
            let id = self.rounds_len.read() + 1;
            self.rounds_len.write(id);
            // A new id has never been written, so every field not set here is
            // already zero, false or the zero address.
            let rp = self.rounds.entry(id);
            rp.status.write(STATUS_OPEN);
            rp.start_time.write(start_time);
            rp.last_progress.write(now);
            rp.entry_fee.write(entry_fee);
            rp.min_players.write(min_players);
            rp.max_players.write(max_players);
            rp.creator.write(caller);
            self.emit(RoundCreated { round: id, start_time, creator: caller, entry_fee, min_players, max_players });
            if !house {
                add_player(ref self, id, caller);
            }
            id
        }

        // ---------- owner ----------

        fn set_fate(ref self: ContractState, fate: ContractAddress) {
            only_owner(@self);
            self.config.fate.write(fate);
        }

        // claim_treasury and claim_forfeits read the treasury when called, so a
        // new address also receives the share of rounds that already finished.
        fn set_treasury(ref self: ContractState, treasury: ContractAddress) {
            only_owner(@self);
            assert(!treasury.is_zero(), 'zero treasury');
            self.config.treasury.write(treasury);
        }

        // The bounds a NEW room must fit, so limits can grow step by step without a
        // redeploy. A room keeps the fee and player range it was created with, and
        // no running round reads these fields, except challenge_seconds, which sets
        // the window of every result submitted after the change. max_live_rounds 0
        // stops players from opening rooms; the owner and Fate are never capped.
        fn set_room_bounds(
            ref self: ContractState,
            min_entry_fee: u256,
            max_entry_fee: u256,
            min_players_floor: u32,
            max_players_cap: u32,
            max_live_rounds: u32,
            max_lobby_lead: u64,
            challenge_seconds: u64,
        ) {
            only_owner(@self);
            assert(min_entry_fee > 0, 'min entry fee');
            assert(max_entry_fee >= min_entry_fee, 'max entry fee');
            assert(min_players_floor >= 2, 'players floor');
            assert(max_players_cap >= min_players_floor, 'players cap');
            assert(max_lobby_lead > 0, 'max lobby lead');
            assert(challenge_seconds > 0, 'timeouts');
            self.config.min_entry_fee.write(min_entry_fee);
            self.config.max_entry_fee.write(max_entry_fee);
            self.config.min_players_floor.write(min_players_floor);
            self.config.max_players_cap.write(max_players_cap);
            self.config.max_live_rounds.write(max_live_rounds);
            self.config.max_lobby_lead.write(max_lobby_lead);
            self.config.challenge_seconds.write(challenge_seconds);
            self.emit(
                RoomBoundsSet {
                    min_entry_fee, max_entry_fee, min_players_floor, max_players_cap, max_live_rounds, max_lobby_lead, challenge_seconds,
                },
            );
        }

        fn freeze_round(ref self: ContractState, round: u64) {
            only_owner(@self);
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_RESULT, 'not in result');
            assert(get_block_timestamp() < rp.finalize_after.read(), 'window closed');
            rp.status.write(STATUS_FROZEN);
            rp.last_progress.write(get_block_timestamp()); // starts the owner's deadline to resolve
            self.emit(RoundFrozen { round });
        }

        fn resolve_round(ref self: ContractState, round: u64, bundle_hash: felt252, amounts: Array<u256>) {
            only_owner(@self);
            assert(round_status(@self, round) == STATUS_FROZEN, 'not frozen');
            store_payouts(ref self, round, bundle_hash, amounts, get_block_timestamp());
        }

        // ---------- players ----------

        fn join(ref self: ContractState, round: u64) {
            assert(round_status(@self, round) == STATUS_OPEN, 'round not open');
            add_player(ref self, round, get_caller_address());
        }

        fn buy_passes(ref self: ContractState, round: u64, qty: u32) {
            let status = round_status(@self, round);
            let (caller, index_plus_one) = require_live_player(@self, round, status);
            assert(qty > 0, 'qty');
            let sp = self.stats.entry((round, caller));
            let bought = sp.passes_bought.read();
            assert(bought + qty <= self.config.max_pass_purchases.read(), 'pass limit');
            let rp = self.rounds.entry(round);
            let cost = discounted(
                passes_cost(self.config.pass_bps.read(), self.config.pass_step_bps.read(), rp.entry_fee.read(), bought, qty),
                rp.night_market.read(),
            );
            sp.passes_bought.write(bought + qty);
            record_purchase(ref self, round, caller, index_plus_one, KIND_PASS, qty, cost);
        }

        fn buy_lanterns(ref self: ContractState, round: u64, qty: u32) {
            let status = round_status(@self, round);
            let (caller, index_plus_one) = require_live_player(@self, round, status);
            assert(qty > 0, 'qty');
            let sp = self.stats.entry((round, caller));
            let bought = sp.lanterns_bought.read();
            assert(bought + qty <= self.config.max_lanterns.read(), 'lantern limit');
            let rp = self.rounds.entry(round);
            let cost = discounted(lanterns_cost(self.config.lantern_bps.read(), rp.entry_fee.read(), qty), rp.night_market.read());
            sp.lanterns_bought.write(bought + qty);
            record_purchase(ref self, round, caller, index_plus_one, KIND_LANTERN, qty, cost);
        }

        fn buy_item(ref self: ContractState, round: u64, item: u8, qty: u32) {
            let status = round_status(@self, round);
            assert(item == ITEM_CHARM || item == ITEM_MIRROR, 'unknown item');
            let (caller, index_plus_one) = require_live_player(@self, round, status);
            assert(qty > 0, 'qty');
            let bought = items_bought(@self, round, caller, item);
            assert(bought + qty <= item_cap(@self, item), 'item limit');
            let rp = self.rounds.entry(round);
            let cost = discounted(items_cost(item_bps(@self, item), rp.entry_fee.read(), bought, qty), rp.night_market.read());
            let sp = self.stats.entry((round, caller));
            if item == ITEM_CHARM {
                sp.charms_bought.write(bought + qty);
            } else {
                sp.mirrors_bought.write(bought + qty);
            }
            record_purchase(ref self, round, caller, index_plus_one, item, qty, cost);
        }

        fn antidote_commit(ref self: ContractState, round: u64, bid_hash: felt252, deposit: u256) {
            let status = round_status(@self, round);
            let (caller, _) = require_live_player(@self, round, status);
            let now = get_block_timestamp();
            let open_time = self.rounds.entry(round).open_time.read();
            assert(now >= open_time + self.config.antidote_commit_start.read(), 'auction not open');
            assert(now < open_time + self.config.antidote_commit_end.read(), 'commit phase over');
            let sp = self.stats.entry((round, caller));
            assert(sp.antidote_bid_hash.read() == 0, 'already committed');
            assert(bid_hash != 0 && deposit > 0, 'bad commit');
            sp.antidote_bid_hash.write(bid_hash);
            sp.antidote_deposit.write(deposit);
            pull(@self, caller, deposit);
            self.emit(AntidoteCommitted { round, player: caller, deposit });
        }

        fn antidote_reveal(ref self: ContractState, round: u64, bid: u256, salt: felt252) {
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_PLAYING, 'round not playing');
            let now = get_block_timestamp();
            let open_time = rp.open_time.read();
            assert(now >= open_time + self.config.antidote_commit_end.read(), 'reveal not open');
            assert(now < open_time + self.config.antidote_reveal_end.read(), 'reveal phase over');
            let caller = get_caller_address();
            let sp = self.stats.entry((round, caller));
            let committed_hash = sp.antidote_bid_hash.read();
            assert(committed_hash != 0, 'no commit');
            assert(!sp.eliminated.read(), 'eliminated');
            assert(sp.antidote_bid.read() == 0, 'already revealed');
            let h = poseidon_hash_span(array![bid.low.into(), bid.high.into(), salt, caller.into()].span());
            assert(h == committed_hash, 'bad reveal');
            assert(bid > 0 && bid <= sp.antidote_deposit.read(), 'bid exceeds deposit');
            sp.antidote_bid.write(bid);
            if bid > rp.antidote_high.read() {
                rp.antidote_high.write(bid);
                rp.antidote_winner.write(caller);
            }
            self.emit(AntidoteRevealed { round, player: caller, bid });
        }

        // Anyone may settle once the reveal phase is over. The winner pays by
        // keeping their bid in the pot; the item reaches them as a credit in the
        // epoch that is open. A dead winner, or a game that is already over,
        // voids the auction and every deposit comes back.
        fn antidote_settle(ref self: ContractState, round: u64) {
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_PLAYING, 'round not playing');
            assert(!rp.antidote_settled.read(), 'already settled');
            assert(!rp.committed.read(), 'epoch resolving, retry');
            assert(get_block_timestamp() >= rp.open_time.read() + self.config.antidote_reveal_end.read(), 'reveal not over');
            let winner = rp.antidote_winner.read();
            if winner.is_zero() || rp.game_over.read() {
                void_antidote(ref self, round);
                return;
            }
            let sp = self.stats.entry((round, winner));
            if sp.eliminated.read() {
                void_antidote(ref self, round);
                return;
            }
            let high = rp.antidote_high.read();
            rp.antidote_settled.write(true);
            rp.pool.write(rp.pool.read() + high);
            sp.paid.write(sp.paid.read() + high); // refunded with the rest if the round is ever cancelled
            let seq = rp.purchase_count.read();
            rp.purchase_count.write(seq + 1);
            let index = sp.index_plus_one.read() - 1;
            self.emit(AntidoteWon { round, player: winner, index, bid: high, epoch: rp.open_epoch.read(), seq });
        }

        fn antidote_withdraw(ref self: ContractState, round: u64) {
            let rp = self.rounds.entry(round);
            let cancelled = round_status(@self, round) == STATUS_CANCELLED;
            let settled = rp.antidote_settled.read();
            assert(settled || cancelled, 'not settled');
            let caller = get_caller_address();
            let sp = self.stats.entry((round, caller));
            let deposit = sp.antidote_deposit.read();
            assert(deposit > 0, 'nothing to withdraw');
            assert(!sp.antidote_withdrawn.read(), 'already withdrawn');
            let real_auction = settled && !rp.antidote_void.read();
            // The winner's bid already sits in the pot (and in their refundable total).
            let keep = if real_auction && caller == rp.antidote_winner.read() {
                rp.antidote_high.read()
            } else {
                0
            };
            // A bidder who never revealed loses 10% of the deposit, so a commit cannot be a
            // free option. Only one who was taken before the reveal phase closed is excused
            // (they could no longer reveal). Waiting to be taken later, or for a cancel after
            // the auction settled, changes nothing.
            let alive_at_reveal_end = !sp.eliminated.read()
                || sp.eliminated_at.read() >= rp.open_time.read() + self.config.antidote_reveal_end.read();
            let forfeit = if real_auction && sp.antidote_bid.read() == 0 && alive_at_reveal_end {
                deposit / 10
            } else {
                0
            };
            sp.antidote_withdrawn.write(true);
            if forfeit > 0 {
                self.forfeits.write(self.forfeits.read() + forfeit);
            }
            push(@self, caller, deposit - keep - forfeit);
        }

        fn claim(ref self: ContractState, round: u64) {
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_RESULT, 'no result');
            assert(get_block_timestamp() >= rp.finalize_after.read(), 'challenge window');
            let caller = get_caller_address();
            let sp = self.stats.entry((round, caller));
            assert(!sp.claimed.read(), 'already claimed');
            let payout = sp.payout.read();
            assert(payout > 0, 'nothing to claim');
            sp.claimed.write(true);
            push(@self, caller, payout);
            self.emit(Claimed { round, player: caller, amount: payout });
        }

        fn claim_refund(ref self: ContractState, round: u64) {
            assert(round_status(@self, round) == STATUS_CANCELLED, 'not cancelled');
            let caller = get_caller_address();
            let sp = self.stats.entry((round, caller));
            assert(sp.index_plus_one.read() != 0, 'not a player');
            assert(!sp.claimed.read(), 'already refunded');
            sp.claimed.write(true);
            let paid = sp.paid.read();
            push(@self, caller, paid);
            self.emit(Refunded { round, player: caller, amount: paid });
        }

        // Anyone may cancel a round that never reached the minimum, or one where
        // Fate stopped making progress. The owner may cancel before play starts,
        // and a creator may cancel their own OPEN room while they are its only player.
        fn cancel_round(ref self: ContractState, round: u64) {
            let rp = self.rounds.entry(round);
            let prior = round_status(@self, round);
            let now = get_block_timestamp();
            let caller = get_caller_address();
            let allowed = if prior == STATUS_OPEN {
                // The lobby closes at start_time + cancel_grace; a round that has not
                // started by then can be cancelled by anyone, whatever the count.
                let sole_creator = caller == rp.creator.read()
                    && rp.player_count.read() == 1
                    && self.players.read((round, 0)) == caller;
                caller == self.config.owner.read()
                    || now >= rp.start_time.read() + self.config.cancel_grace.read()
                    || sole_creator
            } else if prior == STATUS_STARTING {
                caller == self.config.owner.read() || now >= rp.last_progress.read() + self.config.stall_timeout.read()
            } else if prior == STATUS_PLAYING {
                now >= rp.last_progress.read() + self.config.stall_timeout.read()
            } else if prior == STATUS_FROZEN {
                // The owner did not resolve a frozen round in time: everyone gets refunds.
                now >= rp.last_progress.read() + self.config.cancel_grace.read()
            } else {
                false
            };
            assert(allowed, 'cannot cancel');
            rp.status.write(STATUS_CANCELLED);
            // A FROZEN round already left play through submit_result.
            if prior == STATUS_OPEN || prior == STATUS_STARTING || prior == STATUS_PLAYING {
                leave_play(ref self, rp.creator.read());
            }
            self.emit(Cancelled { round });
        }

        fn flag_round(ref self: ContractState, round: u64, reason: felt252) {
            assert(round_status(@self, round) == STATUS_RESULT, 'not in result');
            assert(get_block_timestamp() < self.rounds.entry(round).finalize_after.read(), 'window closed');
            self.emit(Flagged { round, by: get_caller_address(), reason });
        }

        fn claim_forfeits(ref self: ContractState) {
            let amount = self.forfeits.read();
            assert(amount > 0, 'nothing to claim');
            self.forfeits.write(0);
            push(@self, self.config.treasury.read(), amount);
        }

        // ---------- Fate ----------

        fn start_round(ref self: ContractState, round: u64, players_hash: felt252, player_count: u32, secret_commit: felt252) {
            only_fate(@self);
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_OPEN, 'round not open');
            let count = rp.player_count.read();
            assert(count >= rp.min_players.read(), 'not enough players');
            // players_hash must cover exactly the players the contract holds.
            assert(player_count == count, 'player count changed');
            assert(secret_commit != 0, 'missing secret commit');
            assert(get_block_timestamp() >= rp.start_time.read() || count == rp.max_players.read(), 'too early');
            let setup_block = get_block_number();
            rp.status.write(STATUS_STARTING);
            rp.setup_block.write(setup_block);
            rp.players_hash.write(players_hash);
            rp.secret_commit.write(secret_commit);
            rp.last_progress.write(get_block_timestamp());
            self.emit(RoundStarting { round, setup_block, players_hash, secret_commit });
        }

        fn open_round(ref self: ContractState, round: u64, state_hash: felt252, risk_list: Array<u32>) {
            only_fate(@self);
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_STARTING, 'round not starting');
            let seed = block_randomness(@self, round, 'setup', rp.setup_block.read());
            let now = get_block_timestamp();
            rp.seed.write(seed);
            rp.status.write(STATUS_PLAYING);
            rp.open_time.write(now);
            rp.last_progress.write(now);
            // open_epoch is still 0 and committed still false: only commit_epoch
            // and finalize_epoch change them, and both need a PLAYING round.
            self.emit(RoundOpened { round, seed, state_hash, risk_list: risk_list.span() });
        }

        fn commit_epoch(ref self: ContractState, round: u64, epoch: u32, actions_hash: felt252, purchase_count: u32) {
            only_fate(@self);
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_PLAYING, 'round not playing');
            assert(!rp.game_over.read(), 'game over');
            assert(epoch == rp.open_epoch.read(), 'wrong epoch');
            assert(!rp.committed.read(), 'already committed');
            // The batch must credit every purchase made so far, no more, no less.
            assert(purchase_count == rp.purchase_count.read(), 'purchases changed');
            let block = get_block_number();
            // Each epoch is committed once (open_epoch only grows), so its other
            // fields are still zero.
            let ep = self.epochs.entry((round, epoch));
            ep.actions_hash.write(actions_hash);
            ep.commit_block.write(block);
            rp.committed.write(true);
            rp.last_progress.write(get_block_timestamp());
            self.emit(EpochCommitted { round, epoch, actions_hash, commit_block: block });
        }

        fn reveal_randomness(ref self: ContractState, round: u64, epoch: u32) -> felt252 {
            let ep = self.epochs.entry((round, epoch));
            let commit_block = ep.commit_block.read();
            assert(commit_block != 0, 'epoch not committed');
            let mut randomness = ep.randomness.read();
            if randomness == 0 {
                randomness = block_randomness(@self, round, epoch.into(), commit_block);
                ep.randomness.write(randomness);
            }
            randomness
        }

        fn finalize_epoch(
            ref self: ContractState,
            round: u64,
            epoch: u32,
            state_hash: felt252,
            risk_list: Array<u32>,
            eliminated: Array<u32>,
            night_market: bool,
            game_over: bool,
        ) {
            only_fate(@self);
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_PLAYING, 'round not playing');
            assert(epoch == rp.open_epoch.read() && rp.committed.read(), 'epoch not committed');
            let randomness = self.reveal_randomness(round, epoch);
            let ep = self.epochs.entry((round, epoch));
            ep.state_hash.write(state_hash);
            ep.finalized.write(true);
            let player_count = rp.player_count.read();
            let mut i: u32 = 0;
            while i < eliminated.len() {
                let idx = *eliminated.at(i);
                assert(idx < player_count, 'bad index');
                let who = self.players.read((round, idx));
                let sp = self.stats.entry((round, who));
                sp.eliminated.write(true);
                sp.eliminated_at.write(get_block_timestamp());
                i += 1;
            }
            rp.open_epoch.write(epoch + 1);
            rp.committed.write(false);
            rp.night_market.write(night_market);
            rp.game_over.write(game_over);
            rp.last_progress.write(get_block_timestamp());
            self.emit(EpochFinalized { round, epoch, randomness, state_hash, risk_list: risk_list.span(), eliminated: eliminated.span(), night_market });
        }

        fn submit_result(ref self: ContractState, round: u64, bundle_hash: felt252, amounts: Array<u256>) {
            only_fate(@self);
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_PLAYING, 'round not playing');
            assert(rp.game_over.read(), 'game not over');
            // An auction still running when the game ends can no longer matter: void it
            // so the result never waits for the auction clock.
            if !rp.antidote_settled.read() {
                void_antidote(ref self, round);
            }
            // PLAYING to RESULT: the round leaves play here and only here
            // (resolve_round later goes FROZEN to RESULT and must not count again).
            leave_play(ref self, rp.creator.read());
            store_payouts(ref self, round, bundle_hash, amounts, get_block_timestamp() + self.config.challenge_seconds.read());
        }

        fn claim_treasury(ref self: ContractState, round: u64) {
            let rp = self.rounds.entry(round);
            assert(round_status(@self, round) == STATUS_RESULT, 'no result');
            assert(get_block_timestamp() >= rp.finalize_after.read(), 'challenge window');
            assert(!rp.treasury_claimed.read(), 'already claimed');
            rp.treasury_claimed.write(true);
            push(@self, self.config.treasury.read(), rp.pool.read() - rp.payout_total.read());
        }

        // ---------- views ----------

        fn get_config(self: @ContractState) -> Config {
            self.config.read()
        }

        fn round_count(self: @ContractState) -> u64 {
            self.rounds_len.read()
        }

        fn get_round(self: @ContractState, round: u64) -> Round {
            self.rounds.read(round)
        }

        fn get_epoch(self: @ContractState, round: u64, epoch: u32) -> EpochInfo {
            self.epochs.read((round, epoch))
        }

        fn player_at(self: @ContractState, round: u64, index: u32) -> ContractAddress {
            self.players.read((round, index))
        }

        fn player_stats(self: @ContractState, round: u64, player: ContractAddress) -> PlayerStats {
            self.stats.read((round, player))
        }

        // Price views quote with the round's own fee and night market. They do
        // not check caps; item_price panics on an unknown item (including 3).
        fn pass_price(self: @ContractState, round: u64, player: ContractAddress, qty: u32) -> u256 {
            let rp = self.rounds.entry(round);
            let bought = self.stats.entry((round, player)).passes_bought.read();
            discounted(
                passes_cost(self.config.pass_bps.read(), self.config.pass_step_bps.read(), rp.entry_fee.read(), bought, qty),
                rp.night_market.read(),
            )
        }

        fn lantern_price(self: @ContractState, round: u64, player: ContractAddress, qty: u32) -> u256 {
            let rp = self.rounds.entry(round);
            discounted(lanterns_cost(self.config.lantern_bps.read(), rp.entry_fee.read(), qty), rp.night_market.read())
        }

        fn item_price(self: @ContractState, round: u64, player: ContractAddress, item: u8, qty: u32) -> u256 {
            let rp = self.rounds.entry(round);
            let bought = items_bought(self, round, player, item);
            discounted(items_cost(item_bps(self, item), rp.entry_fee.read(), bought, qty), rp.night_market.read())
        }

        fn forfeits(self: @ContractState) -> u256 {
            self.forfeits.read()
        }

        fn live_rounds(self: @ContractState) -> u32 {
            self.live_rounds.read()
        }
    }
}
