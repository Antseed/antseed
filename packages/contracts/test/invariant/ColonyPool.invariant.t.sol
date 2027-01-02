// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import { AntseedColonyPoolTest } from "../AntseedColonyPool.t.sol";

/**
 * @title ColonyPoolHandler
 * @notice Drives one AntseedColonyPool through random sequences of every call
 *         that moves USDC, ANTS or reward weight: settlements and closes with
 *         honest and over-attributing worker tails, late tails, releases,
 *         epoch changes, emissions pulls, claims, payout links, and fee and
 *         remainder changes. It keeps the sums the invariants compare against.
 * @dev Built on the pool test's fixture and signing helpers. The constructor
 *      argument keeps forge from running the inherited tests a second time.
 */
contract ColonyPoolHandler is AntseedColonyPoolTest {
    uint256 internal constant WORKERS = 4;
    uint256 internal constant MAX_CHANNELS = 10;
    uint128 internal constant CHANNEL_MAX = 1_000e6;

    struct Chan {
        bytes32 id;
        uint128 signed;
        bool closed;
    }

    Chan[] public chans;
    /// @dev The highest cumulative amount the buyer ever signed for a worker on a channel.
    mapping(bytes32 => mapping(address => uint128)) public signedFor;

    uint256[WORKERS] internal workerPks;
    address[WORKERS] public workers;
    /// @dev Every account that can hold USDC, ANTS or weight in the pool.
    address[] public accounts;
    address[2] internal remainders;
    address[2] internal feeRecipients;
    address[2] internal payouts;

    uint256 public firstEpoch;
    uint256 public netIn;
    uint256 public usdcClaimed;
    uint256 public antsPulled;
    uint256 public antsPaidOut;

    // How often each action did something, so a run that exercised nothing is visible.
    uint256 public settles;
    uint256 public closes;
    uint256 public lateTails;
    uint256 public releases;
    uint256 public pulls;
    uint256 public antsClaims;
    uint256 public payoutLinks;
    uint256 public feeChanges;
    /// @dev Settlements and closes of new spend on an open channel that reverted. Whatever
    ///      the tail says, none may: the USDC would stay in AntseedChannels.
    uint256 public refusedSettlements;

    constructor(uint256) {
        setUp();
        firstEpoch = emissions.currentEpoch();
        // Worker keys, ordered by address as a tail requires.
        for (uint256 i = 0; i < WORKERS; i++) {
            workerPks[i] = 0x1001 + i;
        }
        for (uint256 i = 0; i < WORKERS; i++) {
            for (uint256 j = i + 1; j < WORKERS; j++) {
                if (vm.addr(workerPks[j]) < vm.addr(workerPks[i])) {
                    (workerPks[i], workerPks[j]) = (workerPks[j], workerPks[i]);
                }
            }
        }
        for (uint256 i = 0; i < WORKERS; i++) {
            workers[i] = vm.addr(workerPks[i]);
            accounts.push(workers[i]);
        }
        remainders = [remainderSink, address(0x5EED2)];
        feeRecipients = [operator, address(0xFEE2)];
        payouts = [address(0xCA5A), address(0xCA5B)];
        accounts.push(remainders[0]);
        accounts.push(remainders[1]);
        accounts.push(feeRecipients[0]);
        accounts.push(feeRecipients[1]);
        accounts.push(payouts[0]);
        accounts.push(payouts[1]);
    }

    // ─── Actions ────────────────────────────────────────────────────

    /// @notice The buyer signs `delta` more with a tail, and the operator settles it,
    ///         closes on it, or pays the tail from what the channel holds.
    function settle(uint8 chSeed, uint64 delta, uint8 mask, uint64[WORKERS] calldata incs, bool honest, uint8 kind)
        external
    {
        Chan storage c = _pick(chSeed);
        bytes32 id = c.id;
        c.signed += uint128(bound(delta, 0, CHANNEL_MAX - c.signed));
        uint128 signed = c.signed;
        bytes memory metadata = _meta(signed, _signTail(id, signed, mask, incs, honest));
        bytes memory sig = _signSpend(id, signed, metadata);

        bool advances = !c.closed && signed > _settled(id);
        kind = c.closed ? 7 : kind % 8;
        vm.prank(operator);
        if (kind == 7) {
            try pool.attributeHeld(id, signed, metadata, sig) {
                lateTails++;
            } catch { }
        } else if (kind == 6) {
            try pool.close(id, signed, metadata, sig) returns (uint256 net) {
                netIn += net;
                c.closed = true;
                closes++;
            } catch {
                if (advances) refusedSettlements++;
            }
        } else {
            try pool.settle(id, signed, metadata, sig) returns (uint256 net) {
                netIn += net;
                settles++;
            } catch {
                if (advances) refusedSettlements++;
            }
        }
    }

    function release(uint8 chSeed) external {
        uint256 n = chans.length;
        if (n == 0) return;
        // Prefer a closed channel that still holds something: only those can release.
        bytes32 id = chans[chSeed % n].id;
        for (uint256 i = 0; i < n; i++) {
            Chan storage c = chans[(chSeed + i) % n];
            (, uint256 held) = pool.heldUnattributed(c.id);
            if (c.closed && held > 0) {
                id = c.id;
                break;
            }
        }
        (, uint256 heldBefore) = pool.heldUnattributed(id);
        try pool.releaseHeld(id) {
            (, uint256 heldAfter) = pool.heldUnattributed(id);
            if (heldAfter < heldBefore) releases++;
        } catch { }
    }

    function warp(uint32 secs) external {
        vm.warp(block.timestamp + bound(secs, 1 hours, 9 days));
    }

    function claimUsdc(uint8 seed) external {
        address account = accounts[seed % accounts.length];
        uint256 owed = pool.usdcBalance(account);
        vm.prank(account);
        try pool.claimUsdc() {
            usdcClaimed += owed;
        } catch { }
    }

    function pullEmissions(uint8 seed) external {
        uint256 current = emissions.currentEpoch();
        if (current == firstEpoch) return;
        uint256 before = ants.balanceOf(address(pool));
        try pool.claimEpochEmissions(address(emissions), _epochs1(firstEpoch + seed % (current - firstEpoch))) {
            antsPulled += ants.balanceOf(address(pool)) - before;
            pulls++;
        } catch { }
    }

    function claimAnts(uint8 accountSeed, uint8 epochSeed) external {
        address account = accounts[accountSeed % accounts.length];
        uint256 epoch = firstEpoch + epochSeed % (emissions.currentEpoch() - firstEpoch + 1);
        uint256 before = ants.balanceOf(address(pool));
        vm.prank(account);
        try pool.claimAnts(address(emissions), _epochs1(epoch)) {
            antsPaidOut += before - ants.balanceOf(address(pool));
            antsClaims++;
        } catch { }
    }

    function claimOwedAnts(uint8 seed) external {
        address account = accounts[seed % accounts.length];
        uint256 before = ants.balanceOf(address(pool));
        vm.prank(account);
        try pool.claimOwedAnts() {
            antsPaidOut += before - ants.balanceOf(address(pool));
        } catch { }
    }

    function setPayout(uint8 workerSeed, uint8 payoutSeed) external {
        uint256 i = workerSeed % WORKERS;
        address payout = payouts[payoutSeed % 2];
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signPayout(workerPks[i], workers[i], payout, pool.payoutNonce(workers[i]), deadline);
        try pool.setPayout(workers[i], payout, deadline, sig) {
            payoutLinks++;
        } catch { }
    }

    function setOperatorFee(uint16 feeBps, uint8 recipientSeed) external {
        vm.prank(owner);
        pool.setOperatorFee(bound(feeBps, 0, 2_000), feeRecipients[recipientSeed % 2]);
        feeChanges++;
    }

    function setRemainderRecipient(uint8 seed) external {
        vm.prank(owner);
        pool.setRemainderRecipient(remainders[seed % 2]);
    }

    // ─── Internals ──────────────────────────────────────────────────

    function _pick(uint8 seed) internal returns (Chan storage) {
        if (chans.length == 0 || (seed % 8 == 0 && chans.length < MAX_CHANNELS)) {
            bytes32 id = _reserve(bytes32(uint256(0xC0100 + chans.length)), CHANNEL_MAX);
            chans.push(Chan({ id: id, signed: 0, closed: false }));
            return chans[chans.length - 1];
        }
        return chans[seed % chans.length];
    }

    /// @dev The tail the buyer signs at `signed`: for each worker in `mask`, a
    ///      cumulative amount raised by its `incs`. An honest buyer never
    ///      attributes more than it signed in all; a dishonest one may.
    function _signTail(bytes32 id, uint128 signed, uint8 mask, uint64[WORKERS] calldata incs, bool honest)
        internal
        returns (Entry[] memory es)
    {
        uint256 count;
        for (uint256 i = 0; i < WORKERS; i++) {
            if (mask & (1 << i) != 0) count++;
        }
        es = new Entry[](count);
        uint256 attributed;
        for (uint256 i = 0; i < WORKERS; i++) {
            attributed += signedFor[id][workers[i]];
        }
        uint256 room = signed > attributed ? signed - attributed : 0;
        uint256 k;
        for (uint256 i = 0; i < WORKERS; i++) {
            if (mask & (1 << i) == 0) continue;
            uint256 inc = honest ? bound(incs[i], 0, room) : bound(incs[i], 0, 2 * uint256(CHANNEL_MAX));
            if (honest) room -= inc;
            uint128 amount = signedFor[id][workers[i]] + uint128(inc);
            signedFor[id][workers[i]] = amount;
            es[k++] = Entry(workers[i], amount);
        }
    }

    // ─── What the invariants read ───────────────────────────────────

    function chanCount() external view returns (uint256) {
        return chans.length;
    }

    function accountCount() external view returns (uint256) {
        return accounts.length;
    }

    function currentEpoch() external view returns (uint256) {
        return emissions.currentEpoch();
    }

    function poolUsdc() external view returns (uint256 balance, uint256 owed, uint256 held) {
        return (usdc.balanceOf(address(pool)), pool.totalUsdcOwed(), pool.totalUsdcHeld());
    }

    function sumUsdcBalances() external view returns (uint256 sum) {
        for (uint256 i = 0; i < accounts.length; i++) {
            sum += pool.usdcBalance(accounts[i]);
        }
    }

    function sumHeldNet() external view returns (uint256 sum) {
        for (uint256 i = 0; i < chans.length; i++) {
            (, uint256 net) = pool.heldUnattributed(chans[i].id);
            sum += net;
        }
    }

    /// @dev Of `epoch`: the weight accounts hold, the weight channels hold, and the total the pool recorded.
    function epochWeights(uint256 epoch) external view returns (uint256 credited, uint256 held, uint256 total) {
        for (uint256 i = 0; i < accounts.length; i++) {
            credited += pool.epochWeight(address(emissions), epoch, accounts[i]);
        }
        for (uint256 i = 0; i < chans.length; i++) {
            (address heldEmissions, uint256 heldEpoch, uint256 weight) = pool.heldWeight(chans[i].id);
            if (heldEmissions == address(emissions) && heldEpoch == epoch) held += weight;
        }
        total = pool.epochTotalWeight(address(emissions), epoch);
    }

    /// @dev Of `epoch`: the ANTS pulled for it, and what accounts claimed and can still claim of them.
    function epochAnts(uint256 epoch) external view returns (uint256 pulled, uint256 claimed, uint256 pending) {
        pulled = pool.epochAnts(address(emissions), epoch);
        uint256[] memory single = _epochs1(epoch);
        for (uint256 i = 0; i < accounts.length; i++) {
            claimed += pool.antsClaimed(address(emissions), epoch, accounts[i]);
            pending += pool.pendingAnts(accounts[i], address(emissions), single);
        }
    }

    function poolAnts() external view returns (uint256 balance, uint256 owedOutright) {
        balance = ants.balanceOf(address(pool));
        for (uint256 i = 0; i < accounts.length; i++) {
            owedOutright += pool.antsOwed(accounts[i]);
        }
    }

    /// @dev Of channel `index`: what the pool settled, credited to workers in channel units and still holds.
    function channelUnits(uint256 index)
        external
        view
        returns (uint256 settled, uint256 credited, uint256 heldGross, bool overpaid)
    {
        bytes32 id = chans[index].id;
        for (uint256 i = 0; i < WORKERS; i++) {
            uint128 paid;
            (settled, paid) = pool.workerCredit(id, workers[i]);
            credited += paid;
            if (paid > signedFor[id][workers[i]]) overpaid = true;
        }
        (heldGross,) = pool.heldUnattributed(id);
    }
}

/**
 * @title ColonyPoolInvariants
 * @notice What must hold for an AntseedColonyPool after any sequence of calls.
 */
contract ColonyPoolInvariants is Test {
    ColonyPoolHandler internal handler;

    function setUp() public {
        handler = new ColonyPoolHandler(0);
        bytes4[] memory selectors = new bytes4[](10);
        selectors[0] = handler.settle.selector;
        selectors[1] = handler.release.selector;
        selectors[2] = handler.warp.selector;
        selectors[3] = handler.claimUsdc.selector;
        selectors[4] = handler.pullEmissions.selector;
        selectors[5] = handler.claimAnts.selector;
        selectors[6] = handler.claimOwedAnts.selector;
        selectors[7] = handler.setPayout.selector;
        selectors[8] = handler.setOperatorFee.selector;
        selectors[9] = handler.setRemainderRecipient.selector;
        targetSelector(FuzzSelector({ addr: address(handler), selectors: selectors }));
        targetContract(address(handler));
    }

    /// @notice The pool holds exactly the USDC it owes and holds, and all of it has an owner.
    function invariant_usdcIsAllAccountedFor() public view {
        (uint256 balance, uint256 owed, uint256 held) = handler.poolUsdc();
        assertEq(balance, owed + held, "pool USDC != owed + held");
        assertEq(handler.sumUsdcBalances(), owed, "balances != totalUsdcOwed");
        assertEq(handler.sumHeldNet(), held, "channel holds != totalUsdcHeld");
    }

    /// @notice Every unit of USDC a settlement paid the pool is claimed, owed or held: none appears or vanishes.
    function invariant_usdcIsConserved() public view {
        (, uint256 owed, uint256 held) = handler.poolUsdc();
        assertEq(handler.usdcClaimed() + owed + held, handler.netIn(), "USDC in != claimed + owed + held");
    }

    /// @notice A worker is never credited more than the buyer signed for it, and a
    ///         channel never credits and holds more than it settled.
    function invariant_channelUnitsNeverExceedWhatSettled() public view {
        uint256 n = handler.chanCount();
        for (uint256 i = 0; i < n; i++) {
            (uint256 settled, uint256 credited, uint256 heldGross, bool overpaid) = handler.channelUnits(i);
            assertFalse(overpaid, "worker credited more than the buyer signed");
            assertLe(credited + heldGross, settled, "credited + held > settled");
        }
    }

    /// @notice A buyer-signed advance on an open channel always settles, whatever its tail attributes.
    function invariant_newSpendAlwaysSettles() public view {
        assertEq(handler.refusedSettlements(), 0, "a settlement of new spend reverted");
    }

    /// @notice Every reward epoch's weight has an owner: accounts and channel holds add up to its total.
    function invariant_epochWeightIsAllOwned() public view {
        uint256 last = handler.currentEpoch();
        for (uint256 epoch = handler.firstEpoch(); epoch <= last; epoch++) {
            (uint256 credited, uint256 held, uint256 total) = handler.epochWeights(epoch);
            assertEq(credited + held, total, "epoch weight != credited + held");
        }
    }

    /// @notice No epoch pays out more ANTS than were pulled for it, and the pool
    ///         holds every ANTS it has not paid out.
    function invariant_antsAreNeverOverpaid() public view {
        uint256 last = handler.currentEpoch();
        uint256 unclaimed;
        for (uint256 epoch = handler.firstEpoch(); epoch <= last; epoch++) {
            (uint256 pulled, uint256 claimed, uint256 pending) = handler.epochAnts(epoch);
            assertLe(claimed + pending, pulled, "epoch pays more ANTS than it pulled");
            unclaimed += pulled - claimed;
        }
        (uint256 balance, uint256 owedOutright) = handler.poolAnts();
        assertEq(balance, unclaimed + owedOutright, "pool ANTS != unclaimed + owed");
        assertEq(balance, handler.antsPulled() - handler.antsPaidOut(), "pool ANTS != pulled - paid out");
    }

    /// @notice One long seeded sequence, checked as it goes, that must reach every
    ///         path the invariants are about: a campaign that only reverted proves nothing.
    function test_longRandomSequenceExercisesEveryPath() public {
        uint64[4] memory incs;
        for (uint256 step = 0; step < 1_000; step++) {
            uint256 r = uint256(keccak256(abi.encode("colony-pool-sequence", step)));
            uint256 action = r % 20;
            uint8 a = uint8(r >> 8);
            uint8 b = uint8(r >> 16);
            if (action < 9) {
                for (uint256 i = 0; i < 4; i++) {
                    incs[i] = uint64(uint256(keccak256(abi.encode(r, i))) % 40e6);
                }
                handler.settle(a, uint64((r >> 24) % 60e6), b, incs, (r >> 90) % 4 != 0, uint8(r >> 100));
            } else if (action < 11) {
                handler.release(a);
            } else if (action < 13) {
                handler.warp(uint32(r >> 24));
            } else if (action < 14) {
                handler.claimUsdc(a);
            } else if (action < 16) {
                handler.pullEmissions(a);
            } else if (action < 17) {
                handler.claimAnts(a, b);
            } else if (action < 18) {
                handler.claimOwedAnts(a);
            } else if (action < 19) {
                handler.setPayout(a, b);
            } else if ((r >> 32) % 2 == 0) {
                handler.setOperatorFee(uint16(r >> 24), a);
            } else {
                handler.setRemainderRecipient(a);
            }
            if (step % 50 == 0) _checkAll();
        }
        _checkAll();
        assertGt(handler.settles(), 50, "settlements");
        assertGt(handler.closes(), 3, "closes");
        assertGt(handler.lateTails(), 3, "late tails");
        assertGt(handler.releases(), 0, "releases");
        assertGt(handler.pulls(), 3, "emission pulls");
        assertGt(handler.antsClaims(), 3, "ANTS claims");
        assertGt(handler.payoutLinks(), 3, "payout links");
        assertGt(handler.usdcClaimed(), 0, "USDC claims");
        assertGt(handler.feeChanges(), 3, "fee changes");
    }

    function _checkAll() internal view {
        invariant_usdcIsAllAccountedFor();
        invariant_usdcIsConserved();
        invariant_channelUnitsNeverExceedWhatSettled();
        invariant_epochWeightIsAllOwned();
        invariant_antsAreNeverOverpaid();
        invariant_newSpendAlwaysSettles();
    }
}
