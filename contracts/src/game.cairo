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
}

#[starknet::interface]
pub trait ICurseGame<TState> {
    // anyone (a creator who is not owner or Fate joins as player 0 and pays the fee)
    fn create_round(ref self: TState, start_time: u64, entry_fee: u256, min_players: u32, max_players: u32) -> u64;
    // owner
    fn set_fate(ref self: TState, fate: ContractAddress);
    fn set_treasury(ref self: TState, treasury: ContractAddress);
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
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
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
        assert(config.max_live_rounds > 0, 'max live rounds');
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

    fn only_owner(self: @ContractState) {
        assert(get_caller_address() == self.config.read().owner, 'only owner');
    }

    fn only_fate(self: @ContractState) {
        assert(get_caller_address() == self.config.read().fate, 'only fate');
    }

    fn load_round(self: @ContractState, round: u64) -> Round {
        let r = self.rounds.read(round);
        assert(r.status != STATUS_NONE, 'no such round');
        r
    }

    fn token(self: @ContractState) -> IERC20Dispatcher {
        IERC20Dispatcher { contract_address: self.config.read().token }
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
    fn passes_cost(cfg: @Config, fee: u256, bought: u32, qty: u32) -> u256 {
        let base: u256 = (*cfg.pass_bps).into();
        let step: u256 = (*cfg.pass_step_bps).into();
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
    fn lanterns_cost(cfg: @Config, fee: u256, qty: u32) -> u256 {
        let bps: u256 = (*cfg.lantern_bps).into();
        let q: u256 = qty.into();
        fee * bps * q / BPS_DENOM
    }

    // Charms and Mirrors double per unit of the same kind:
    // fee * bps * (2^(b+qty) - 2^b) / 10000.
    fn items_cost(cfg: @Config, fee: u256, item: u8, bought: u32, qty: u32) -> u256 {
        let bps = item_bps(cfg, item);
        fee * bps * (pow2(bought + qty) - pow2(bought)) / BPS_DENOM
    }

    fn items_bought(st: @PlayerStats, item: u8) -> u32 {
        if item == ITEM_CHARM {
            *st.charms_bought
        } else if item == ITEM_MIRROR {
            *st.mirrors_bought
        } else {
            panic!("unknown item")
        }
    }

    fn item_cap(cfg: @Config, item: u8) -> u32 {
        if item == ITEM_CHARM {
            *cfg.max_charms
        } else if item == ITEM_MIRROR {
            *cfg.max_mirrors
        } else {
            panic!("unknown item")
        }
    }

    fn item_bps(cfg: @Config, item: u8) -> u256 {
        if item == ITEM_CHARM {
            (*cfg.charm_bps).into()
        } else if item == ITEM_MIRROR {
            (*cfg.mirror_bps).into()
        } else {
            panic!("unknown item")
        }
    }

    // Registers the caller as the next player of an OPEN round and pulls the
    // room's entry fee. Used by join and by the creator's auto-join.
    fn add_player(ref self: ContractState, round: u64, mut r: Round, caller: ContractAddress) {
        let cfg = self.config.read();
        assert(r.status == STATUS_OPEN, 'round not open');
        assert(r.player_count < r.max_players, 'round full');
        assert(get_block_timestamp() < r.start_time + cfg.cancel_grace, 'lobby closed');
        let mut st = self.stats.read((round, caller));
        assert(st.index_plus_one == 0, 'already joined');
        let index = r.player_count;
        st.index_plus_one = index + 1;
        st.paid = r.entry_fee;
        self.stats.write((round, caller), st);
        self.players.write((round, index), caller);
        r.player_count += 1;
        r.pool += r.entry_fee;
        self.rounds.write(round, r);
        pull(@self, caller, r.entry_fee);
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
        let cfg = self.config.read();
        assert(get_block_number() >= after_block + cfg.randomness_delay, 'randomness not ready');
        let h = get_block_hash_syscall(after_block + 1).unwrap_syscall();
        poseidon_hash_span(array![h, round.into(), tag].span())
    }

    fn require_live_player(self: @ContractState, round: u64, r: @Round) -> (ContractAddress, PlayerStats) {
        assert(*r.status == STATUS_PLAYING, 'round not playing');
        assert(!*r.game_over, 'game over');
        // While an epoch resolves the shop is shut: every purchase lands in an
        // epoch whose batch Fate has not committed yet.
        assert(!*r.committed, 'epoch resolving, retry');
        let caller = get_caller_address();
        let st = self.stats.read((round, caller));
        assert(st.index_plus_one != 0, 'not a player');
        assert(!st.eliminated, 'eliminated');
        (caller, st)
    }

    fn record_purchase(
        ref self: ContractState, round: u64, mut r: Round, caller: ContractAddress, mut st: PlayerStats, kind: u8, qty: u32, cost: u256,
    ) {
        st.paid += cost;
        self.stats.write((round, caller), st);
        r.pool += cost;
        let seq = r.purchase_count;
        r.purchase_count += 1;
        self.rounds.write(round, r);
        pull(@self, caller, cost);
        self.emit(Purchased { round, player: caller, index: st.index_plus_one - 1, kind, qty, cost, epoch: r.open_epoch, seq });
    }

    fn store_payouts(ref self: ContractState, round: u64, mut r: Round, bundle_hash: felt252, amounts: Array<u256>, finalize_after: u64) {
        let cfg = self.config.read();
        assert(amounts.len() == r.player_count, 'amounts length');
        let mut total: u256 = 0;
        let mut i: u32 = 0;
        while i < amounts.len() {
            let who = self.players.read((round, i));
            let mut st = self.stats.read((round, who));
            st.payout = *amounts.at(i);
            self.stats.write((round, who), st);
            total += *amounts.at(i);
            i += 1;
        }
        let max_payout = r.pool * (10000 - cfg.treasury_bps).into() / 10000;
        assert(total <= max_payout, 'payouts exceed pool share');
        r.payout_total = total;
        r.result_hash = bundle_hash;
        r.finalize_after = finalize_after;
        r.status = STATUS_RESULT;
        self.rounds.write(round, r);
        self.emit(ResultSubmitted { round, bundle_hash, payout_total: total, finalize_after });
    }

    // Ends the Antidote auction with no winner: every deposit is refunded in full.
    fn void_antidote(ref r: Round) {
        r.antidote_settled = true;
        r.antidote_void = true;
        r.antidote_winner = Zero::zero();
        r.antidote_high = 0;
    }

    #[abi(embed_v0)]
    impl CurseGameImpl of super::ICurseGame<ContractState> {
        // ---------- rooms ----------

        // Anyone may open a room inside the Config bounds. A creator who is not
        // the owner or Fate joins it at once as player 0 and pays the fee in the
        // same call (approve the fee first). The owner and Fate create without
        // joining (the server's automatic house room).
        fn create_round(ref self: ContractState, start_time: u64, entry_fee: u256, min_players: u32, max_players: u32) -> u64 {
            let cfg = self.config.read();
            let caller = get_caller_address();
            let now = get_block_timestamp();
            assert(entry_fee >= cfg.min_entry_fee, 'fee too low');
            assert(entry_fee <= cfg.max_entry_fee, 'fee too high');
            assert(min_players >= cfg.min_players_floor, 'min players too low');
            assert(max_players >= min_players, 'max below min');
            assert(max_players <= cfg.max_players_cap, 'max players too high');
            assert(start_time >= now, 'start in the past');
            assert(start_time <= now + cfg.max_lobby_lead, 'start too far ahead');
            // The live room cap and the per-creator cap bind players only, so a
            // crowd of player rooms can never lock out the house room.
            let house = caller == cfg.owner || caller == cfg.fate;
            let live = self.live_rounds.read();
            let mine = self.creator_live.read(caller);
            if !house {
                assert(live < cfg.max_live_rounds, 'too many live rounds');
                assert(mine < MAX_LIVE_PER_CREATOR, 'you already have a live room');
            }
            self.live_rounds.write(live + 1);
            self.creator_live.write(caller, mine + 1);
            let id = self.rounds_len.read() + 1;
            self.rounds_len.write(id);
            let r = Round {
                status: STATUS_OPEN,
                start_time,
                player_count: 0,
                pool: 0,
                setup_block: 0,
                players_hash: 0,
                seed: 0,
                open_time: 0,
                open_epoch: 0,
                committed: false,
                night_market: false,
                last_progress: now,
                result_hash: 0,
                finalize_after: 0,
                payout_total: 0,
                treasury_claimed: false,
                antidote_high: 0,
                antidote_winner: Zero::zero(),
                antidote_settled: false,
                secret_commit: 0,
                purchase_count: 0,
                game_over: false,
                antidote_void: false,
                entry_fee,
                min_players,
                max_players,
                creator: caller,
            };
            self.rounds.write(id, r);
            self.emit(RoundCreated { round: id, start_time, creator: caller, entry_fee, min_players, max_players });
            if !house {
                add_player(ref self, id, r, caller);
            }
            id
        }

        // ---------- owner ----------

        fn set_fate(ref self: ContractState, fate: ContractAddress) {
            only_owner(@self);
            let mut cfg = self.config.read();
            cfg.fate = fate;
            self.config.write(cfg);
        }

        // claim_treasury and claim_forfeits read the treasury when called, so a
        // new address also receives the share of rounds that already finished.
        fn set_treasury(ref self: ContractState, treasury: ContractAddress) {
            only_owner(@self);
            assert(!treasury.is_zero(), 'zero treasury');
            let mut cfg = self.config.read();
            cfg.treasury = treasury;
            self.config.write(cfg);
        }

        fn freeze_round(ref self: ContractState, round: u64) {
            only_owner(@self);
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_RESULT, 'not in result');
            assert(get_block_timestamp() < r.finalize_after, 'window closed');
            r.status = STATUS_FROZEN;
            r.last_progress = get_block_timestamp(); // starts the owner's deadline to resolve
            self.rounds.write(round, r);
            self.emit(RoundFrozen { round });
        }

        fn resolve_round(ref self: ContractState, round: u64, bundle_hash: felt252, amounts: Array<u256>) {
            only_owner(@self);
            let r = load_round(@self, round);
            assert(r.status == STATUS_FROZEN, 'not frozen');
            store_payouts(ref self, round, r, bundle_hash, amounts, get_block_timestamp());
        }

        // ---------- players ----------

        fn join(ref self: ContractState, round: u64) {
            let r = load_round(@self, round);
            add_player(ref self, round, r, get_caller_address());
        }

        fn buy_passes(ref self: ContractState, round: u64, qty: u32) {
            let cfg = self.config.read();
            let r = load_round(@self, round);
            let (caller, mut st) = require_live_player(@self, round, @r);
            assert(qty > 0, 'qty');
            assert(st.passes_bought + qty <= cfg.max_pass_purchases, 'pass limit');
            let cost = discounted(passes_cost(@cfg, r.entry_fee, st.passes_bought, qty), r.night_market);
            st.passes_bought += qty;
            record_purchase(ref self, round, r, caller, st, KIND_PASS, qty, cost);
        }

        fn buy_lanterns(ref self: ContractState, round: u64, qty: u32) {
            let cfg = self.config.read();
            let r = load_round(@self, round);
            let (caller, mut st) = require_live_player(@self, round, @r);
            assert(qty > 0, 'qty');
            assert(st.lanterns_bought + qty <= cfg.max_lanterns, 'lantern limit');
            let cost = discounted(lanterns_cost(@cfg, r.entry_fee, qty), r.night_market);
            st.lanterns_bought += qty;
            record_purchase(ref self, round, r, caller, st, KIND_LANTERN, qty, cost);
        }

        fn buy_item(ref self: ContractState, round: u64, item: u8, qty: u32) {
            let cfg = self.config.read();
            let r = load_round(@self, round);
            assert(item == ITEM_CHARM || item == ITEM_MIRROR, 'unknown item');
            let (caller, mut st) = require_live_player(@self, round, @r);
            assert(qty > 0, 'qty');
            let bought = items_bought(@st, item);
            assert(bought + qty <= item_cap(@cfg, item), 'item limit');
            let cost = discounted(items_cost(@cfg, r.entry_fee, item, bought, qty), r.night_market);
            if item == ITEM_CHARM {
                st.charms_bought += qty;
            } else {
                st.mirrors_bought += qty;
            }
            record_purchase(ref self, round, r, caller, st, item, qty, cost);
        }

        fn antidote_commit(ref self: ContractState, round: u64, bid_hash: felt252, deposit: u256) {
            let cfg = self.config.read();
            let r = load_round(@self, round);
            let (caller, mut st) = require_live_player(@self, round, @r);
            let now = get_block_timestamp();
            assert(now >= r.open_time + cfg.antidote_commit_start, 'auction not open');
            assert(now < r.open_time + cfg.antidote_commit_end, 'commit phase over');
            assert(st.antidote_bid_hash == 0, 'already committed');
            assert(bid_hash != 0 && deposit > 0, 'bad commit');
            st.antidote_bid_hash = bid_hash;
            st.antidote_deposit = deposit;
            self.stats.write((round, caller), st);
            pull(@self, caller, deposit);
            self.emit(AntidoteCommitted { round, player: caller, deposit });
        }

        fn antidote_reveal(ref self: ContractState, round: u64, bid: u256, salt: felt252) {
            let cfg = self.config.read();
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_PLAYING, 'round not playing');
            let now = get_block_timestamp();
            assert(now >= r.open_time + cfg.antidote_commit_end, 'reveal not open');
            assert(now < r.open_time + cfg.antidote_reveal_end, 'reveal phase over');
            let caller = get_caller_address();
            let mut st = self.stats.read((round, caller));
            assert(st.antidote_bid_hash != 0, 'no commit');
            assert(!st.eliminated, 'eliminated');
            assert(st.antidote_bid == 0, 'already revealed');
            let h = poseidon_hash_span(array![bid.low.into(), bid.high.into(), salt, caller.into()].span());
            assert(h == st.antidote_bid_hash, 'bad reveal');
            assert(bid > 0 && bid <= st.antidote_deposit, 'bid exceeds deposit');
            st.antidote_bid = bid;
            self.stats.write((round, caller), st);
            if bid > r.antidote_high {
                r.antidote_high = bid;
                r.antidote_winner = caller;
                self.rounds.write(round, r);
            }
            self.emit(AntidoteRevealed { round, player: caller, bid });
        }

        // Anyone may settle once the reveal phase is over. The winner pays by
        // keeping their bid in the pot; the item reaches them as a credit in the
        // epoch that is open. A dead winner, or a game that is already over,
        // voids the auction and every deposit comes back.
        fn antidote_settle(ref self: ContractState, round: u64) {
            let cfg = self.config.read();
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_PLAYING, 'round not playing');
            assert(!r.antidote_settled, 'already settled');
            assert(!r.committed, 'epoch resolving, retry');
            assert(get_block_timestamp() >= r.open_time + cfg.antidote_reveal_end, 'reveal not over');
            if r.antidote_winner.is_zero() || r.game_over {
                void_antidote(ref r);
                self.rounds.write(round, r);
                return;
            }
            let mut st = self.stats.read((round, r.antidote_winner));
            if st.eliminated {
                void_antidote(ref r);
                self.rounds.write(round, r);
                return;
            }
            r.antidote_settled = true;
            r.pool += r.antidote_high;
            st.paid += r.antidote_high; // refunded with the rest if the round is ever cancelled
            self.stats.write((round, r.antidote_winner), st);
            let seq = r.purchase_count;
            r.purchase_count += 1;
            self.rounds.write(round, r);
            self.emit(AntidoteWon { round, player: r.antidote_winner, index: st.index_plus_one - 1, bid: r.antidote_high, epoch: r.open_epoch, seq });
        }

        fn antidote_withdraw(ref self: ContractState, round: u64) {
            let r = load_round(@self, round);
            let cancelled = r.status == STATUS_CANCELLED;
            assert(r.antidote_settled || cancelled, 'not settled');
            let caller = get_caller_address();
            let mut st = self.stats.read((round, caller));
            assert(st.antidote_deposit > 0, 'nothing to withdraw');
            assert(!st.antidote_withdrawn, 'already withdrawn');
            let real_auction = r.antidote_settled && !r.antidote_void;
            // The winner's bid already sits in the pot (and in their refundable total).
            let keep = if real_auction && caller == r.antidote_winner {
                r.antidote_high
            } else {
                0
            };
            // A living bidder who never revealed loses 10%, so a commit cannot be a free option.
            let forfeit = if real_auction && !cancelled && st.antidote_bid == 0 && !st.eliminated {
                st.antidote_deposit / 10
            } else {
                0
            };
            st.antidote_withdrawn = true;
            self.stats.write((round, caller), st);
            if forfeit > 0 {
                self.forfeits.write(self.forfeits.read() + forfeit);
            }
            push(@self, caller, st.antidote_deposit - keep - forfeit);
        }

        fn claim(ref self: ContractState, round: u64) {
            let r = load_round(@self, round);
            assert(r.status == STATUS_RESULT, 'no result');
            assert(get_block_timestamp() >= r.finalize_after, 'challenge window');
            let caller = get_caller_address();
            let mut st = self.stats.read((round, caller));
            assert(!st.claimed, 'already claimed');
            assert(st.payout > 0, 'nothing to claim');
            st.claimed = true;
            self.stats.write((round, caller), st);
            push(@self, caller, st.payout);
            self.emit(Claimed { round, player: caller, amount: st.payout });
        }

        fn claim_refund(ref self: ContractState, round: u64) {
            let r = load_round(@self, round);
            assert(r.status == STATUS_CANCELLED, 'not cancelled');
            let caller = get_caller_address();
            let mut st = self.stats.read((round, caller));
            assert(st.index_plus_one != 0, 'not a player');
            assert(!st.claimed, 'already refunded');
            st.claimed = true;
            self.stats.write((round, caller), st);
            push(@self, caller, st.paid);
            self.emit(Refunded { round, player: caller, amount: st.paid });
        }

        // Anyone may cancel a round that never reached the minimum, or one where
        // Fate stopped making progress. The owner may cancel before play starts,
        // and a creator may cancel their own OPEN room while they are its only player.
        fn cancel_round(ref self: ContractState, round: u64) {
            let cfg = self.config.read();
            let mut r = load_round(@self, round);
            let now = get_block_timestamp();
            let caller = get_caller_address();
            let prior = r.status;
            let allowed = if r.status == STATUS_OPEN {
                // The lobby closes at start_time + cancel_grace; a round that has not
                // started by then can be cancelled by anyone, whatever the count.
                let sole_creator = caller == r.creator
                    && r.player_count == 1
                    && self.players.read((round, 0)) == caller;
                caller == cfg.owner || now >= r.start_time + cfg.cancel_grace || sole_creator
            } else if r.status == STATUS_STARTING {
                caller == cfg.owner || now >= r.last_progress + cfg.stall_timeout
            } else if r.status == STATUS_PLAYING {
                now >= r.last_progress + cfg.stall_timeout
            } else if r.status == STATUS_FROZEN {
                // The owner did not resolve a frozen round in time: everyone gets refunds.
                now >= r.last_progress + cfg.cancel_grace
            } else {
                false
            };
            assert(allowed, 'cannot cancel');
            r.status = STATUS_CANCELLED;
            self.rounds.write(round, r);
            // A FROZEN round already left play through submit_result.
            if prior == STATUS_OPEN || prior == STATUS_STARTING || prior == STATUS_PLAYING {
                leave_play(ref self, r.creator);
            }
            self.emit(Cancelled { round });
        }

        fn flag_round(ref self: ContractState, round: u64, reason: felt252) {
            let r = load_round(@self, round);
            assert(r.status == STATUS_RESULT, 'not in result');
            assert(get_block_timestamp() < r.finalize_after, 'window closed');
            self.emit(Flagged { round, by: get_caller_address(), reason });
        }

        fn claim_forfeits(ref self: ContractState) {
            let amount = self.forfeits.read();
            assert(amount > 0, 'nothing to claim');
            self.forfeits.write(0);
            push(@self, self.config.read().treasury, amount);
        }

        // ---------- Fate ----------

        fn start_round(ref self: ContractState, round: u64, players_hash: felt252, player_count: u32, secret_commit: felt252) {
            only_fate(@self);
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_OPEN, 'round not open');
            assert(r.player_count >= r.min_players, 'not enough players');
            // players_hash must cover exactly the players the contract holds.
            assert(player_count == r.player_count, 'player count changed');
            assert(secret_commit != 0, 'missing secret commit');
            assert(get_block_timestamp() >= r.start_time || r.player_count == r.max_players, 'too early');
            r.status = STATUS_STARTING;
            r.setup_block = get_block_number();
            r.players_hash = players_hash;
            r.secret_commit = secret_commit;
            r.last_progress = get_block_timestamp();
            self.rounds.write(round, r);
            self.emit(RoundStarting { round, setup_block: r.setup_block, players_hash, secret_commit });
        }

        fn open_round(ref self: ContractState, round: u64, state_hash: felt252, risk_list: Array<u32>) {
            only_fate(@self);
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_STARTING, 'round not starting');
            let seed = block_randomness(@self, round, 'setup', r.setup_block);
            r.seed = seed;
            r.status = STATUS_PLAYING;
            r.open_time = get_block_timestamp();
            r.open_epoch = 0;
            r.committed = false;
            r.last_progress = r.open_time;
            self.rounds.write(round, r);
            self.emit(RoundOpened { round, seed, state_hash, risk_list: risk_list.span() });
        }

        fn commit_epoch(ref self: ContractState, round: u64, epoch: u32, actions_hash: felt252, purchase_count: u32) {
            only_fate(@self);
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_PLAYING, 'round not playing');
            assert(!r.game_over, 'game over');
            assert(epoch == r.open_epoch, 'wrong epoch');
            assert(!r.committed, 'already committed');
            // The batch must credit every purchase made so far, no more, no less.
            assert(purchase_count == r.purchase_count, 'purchases changed');
            let block = get_block_number();
            self.epochs.write((round, epoch), EpochInfo { actions_hash, commit_block: block, randomness: 0, state_hash: 0, finalized: false });
            r.committed = true;
            r.last_progress = get_block_timestamp();
            self.rounds.write(round, r);
            self.emit(EpochCommitted { round, epoch, actions_hash, commit_block: block });
        }

        fn reveal_randomness(ref self: ContractState, round: u64, epoch: u32) -> felt252 {
            let mut info = self.epochs.read((round, epoch));
            assert(info.commit_block != 0, 'epoch not committed');
            if info.randomness == 0 {
                info.randomness = block_randomness(@self, round, epoch.into(), info.commit_block);
                self.epochs.write((round, epoch), info);
            }
            info.randomness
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
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_PLAYING, 'round not playing');
            assert(epoch == r.open_epoch && r.committed, 'epoch not committed');
            let randomness = self.reveal_randomness(round, epoch);
            let mut info = self.epochs.read((round, epoch));
            info.state_hash = state_hash;
            info.finalized = true;
            self.epochs.write((round, epoch), info);
            let mut i: u32 = 0;
            while i < eliminated.len() {
                let idx = *eliminated.at(i);
                assert(idx < r.player_count, 'bad index');
                let who = self.players.read((round, idx));
                let mut st = self.stats.read((round, who));
                st.eliminated = true;
                self.stats.write((round, who), st);
                i += 1;
            }
            r.open_epoch = epoch + 1;
            r.committed = false;
            r.night_market = night_market;
            r.game_over = game_over;
            r.last_progress = get_block_timestamp();
            self.rounds.write(round, r);
            self.emit(EpochFinalized { round, epoch, randomness, state_hash, risk_list: risk_list.span(), eliminated: eliminated.span(), night_market });
        }

        fn submit_result(ref self: ContractState, round: u64, bundle_hash: felt252, amounts: Array<u256>) {
            only_fate(@self);
            let cfg = self.config.read();
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_PLAYING, 'round not playing');
            assert(r.game_over, 'game not over');
            // An auction still running when the game ends can no longer matter: void it
            // so the result never waits for the auction clock.
            if !r.antidote_settled {
                void_antidote(ref r);
            }
            // PLAYING to RESULT: the round leaves play here and only here
            // (resolve_round later goes FROZEN to RESULT and must not count again).
            leave_play(ref self, r.creator);
            store_payouts(ref self, round, r, bundle_hash, amounts, get_block_timestamp() + cfg.challenge_seconds);
        }

        fn claim_treasury(ref self: ContractState, round: u64) {
            let cfg = self.config.read();
            let mut r = load_round(@self, round);
            assert(r.status == STATUS_RESULT, 'no result');
            assert(get_block_timestamp() >= r.finalize_after, 'challenge window');
            assert(!r.treasury_claimed, 'already claimed');
            r.treasury_claimed = true;
            self.rounds.write(round, r);
            push(@self, cfg.treasury, r.pool - r.payout_total);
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
            let cfg = self.config.read();
            let r = self.rounds.read(round);
            let st = self.stats.read((round, player));
            discounted(passes_cost(@cfg, r.entry_fee, st.passes_bought, qty), r.night_market)
        }

        fn lantern_price(self: @ContractState, round: u64, player: ContractAddress, qty: u32) -> u256 {
            let cfg = self.config.read();
            let r = self.rounds.read(round);
            discounted(lanterns_cost(@cfg, r.entry_fee, qty), r.night_market)
        }

        fn item_price(self: @ContractState, round: u64, player: ContractAddress, item: u8, qty: u32) -> u256 {
            let cfg = self.config.read();
            let r = self.rounds.read(round);
            let st = self.stats.read((round, player));
            discounted(items_cost(@cfg, r.entry_fee, item, items_bought(@st, item), qty), r.night_market)
        }

        fn forfeits(self: @ContractState) -> u256 {
            self.forfeits.read()
        }

        fn live_rounds(self: @ContractState) -> u32 {
            self.live_rounds.read()
        }
    }
}
