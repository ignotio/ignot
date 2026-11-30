// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20Like, StumpBox} from "../src/StumpBox.sol";

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function totalSupply() external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// StumpBox with the real $IGNOT on a fork of Robinhood Chain (chain id 4663), on the parameters it is deployed with.
/// Skipped unless STUMP_FORK_RPC names a node, for example:
///   anvil --fork-url https://robinhood.daybreak-rpc.network --hardfork cancun --port 8645
///   STUMP_FORK_RPC=http://127.0.0.1:8645 forge test --match-contract StumpBoxForkTest -vv
contract StumpBoxForkTest is Test {
    IERC20 internal constant IGNOT = IERC20(0x6CB26c30326A4598489B34e4D2550d6455f16630);
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 internal constant BURN_AMOUNT = 250_000e18;
    uint256 internal constant MAX_PER_EXAM = 10;
    /// The first Stump round, sha256("stump-2026-12-03"), and its deadline: 3 Dec 2026 13:50:00 UTC.
    /// A literal, because a constant written as sha256(...) is a precompile call each time, which eats a vm.prank.
    bytes32 internal constant EXAM_ID = 0x68f09978734461f6fcf20a4464537e90c83b7a451072b6585fda5a124da1d320;
    uint64 internal constant DEADLINE = 1796305800;
    /// A plain wallet that held about 17.3M IGNOT on 30 Nov 2026. STUMP_FORK_HOLDER names another one.
    address internal constant HOLDER = 0xDCC53F767B1FF36BC90eBbcF3aA7c727beAAecB2;

    StumpBox internal box;
    address internal holder;
    address internal sealer = makeAddr("sealer");
    bytes internal ct = bytes("-----BEGIN AGE ENCRYPTED FILE-----\nquestion\n-----END AGE ENCRYPTED FILE-----\n");

    function setUp() public {
        string memory rpc = vm.envOr("STUMP_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) vm.skip(true, "set STUMP_FORK_RPC to run the fork tests");
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 4663);
        assertEq(EXAM_ID, sha256("stump-2026-12-03"));
        holder = vm.envOr("STUMP_FORK_HOLDER", HOLDER);
        assertTrue(holder != DEAD, "the dead address is not a holder");
        assertGe(IGNOT.balanceOf(holder), (MAX_PER_EXAM + 1) * BURN_AMOUNT, "the holder cannot pay for 11 questions");
        box = new StumpBox(IERC20Like(address(IGNOT)), BURN_AMOUNT, MAX_PER_EXAM, sealer);
        assertEq(box.BURN(), DEAD);
        vm.prank(sealer);
        box.setDeadline(EXAM_ID, DEADLINE);
        assertLt(block.timestamp, DEADLINE);
    }

    function test_fork_submitBurnsExactlyToDead() public {
        uint256 holderBefore = IGNOT.balanceOf(holder);
        uint256 deadBefore = IGNOT.balanceOf(DEAD);
        uint256 supply = IGNOT.totalSupply();
        vm.prank(holder);
        IGNOT.approve(address(box), BURN_AMOUNT);

        vm.recordLogs();
        vm.prank(holder);
        box.submit(EXAM_ID, ct);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertEq(holderBefore - IGNOT.balanceOf(holder), BURN_AMOUNT);
        assertEq(IGNOT.balanceOf(DEAD) - deadBefore, BURN_AMOUNT);
        assertEq(IGNOT.balanceOf(address(box)), 0);
        assertEq(IGNOT.allowance(holder, address(box)), 0);
        assertEq(IGNOT.totalSupply(), supply);
        assertEq(box.submissions(EXAM_ID), 1);
        // Two logs and no more: the token's one Transfer (no fee leg), then Submitted.
        assertEq(logs.length, 2);
        _assertTransfer(logs[0], holder, DEAD, BURN_AMOUNT);
        assertEq(logs[1].emitter, address(box));
        assertEq(logs[1].topics.length, 3);
        assertEq(logs[1].topics[0], StumpBox.Submitted.selector);
        assertEq(logs[1].topics[1], EXAM_ID);
        assertEq(logs[1].topics[2], bytes32(uint256(uint160(holder))));
        assertEq(logs[1].data, abi.encode(keccak256(ct), ct));
    }

    function test_fork_theEleventhQuestionIsFull() public {
        uint256 holderBefore = IGNOT.balanceOf(holder);
        uint256 deadBefore = IGNOT.balanceOf(DEAD);
        vm.startPrank(holder);
        // Allowance and balance cover eleven, so only the cap can refuse the eleventh.
        IGNOT.approve(address(box), (MAX_PER_EXAM + 1) * BURN_AMOUNT);
        for (uint256 i; i < MAX_PER_EXAM; ++i) {
            box.submit(EXAM_ID, ct);
        }
        vm.expectRevert(StumpBox.Full.selector);
        box.submit(EXAM_ID, ct);
        vm.stopPrank();
        assertEq(box.submissions(EXAM_ID), MAX_PER_EXAM);
        assertEq(holderBefore - IGNOT.balanceOf(holder), MAX_PER_EXAM * BURN_AMOUNT);
        assertEq(IGNOT.balanceOf(DEAD) - deadBefore, MAX_PER_EXAM * BURN_AMOUNT);
        assertEq(IGNOT.allowance(holder, address(box)), BURN_AMOUNT);
        assertEq(IGNOT.balanceOf(address(box)), 0);
    }

    function test_fork_afterTheDeadlineIsClosed() public {
        vm.prank(holder);
        IGNOT.approve(address(box), 2 * BURN_AMOUNT);
        vm.warp(DEADLINE - 1);
        vm.prank(holder);
        box.submit(EXAM_ID, ct);
        uint256 holderBefore = IGNOT.balanceOf(holder);
        vm.warp(DEADLINE);
        vm.prank(holder);
        vm.expectRevert(StumpBox.Closed.selector);
        box.submit(EXAM_ID, ct);
        assertEq(IGNOT.balanceOf(holder), holderBefore);
        assertEq(box.submissions(EXAM_ID), 1);
    }

    function test_fork_tooLongIsBadLengthAndTheLongestFits() public {
        vm.startPrank(holder);
        IGNOT.approve(address(box), BURN_AMOUNT);
        vm.expectRevert(StumpBox.BadLength.selector);
        box.submit(EXAM_ID, new bytes(4097));
        box.submit(EXAM_ID, new bytes(4096));
        vm.stopPrank();
        assertEq(box.submissions(EXAM_ID), 1);
    }

    /// The launchpad takes its fee on its own curve and pool only; a plain transferFrom moves the exact amount.
    function test_fork_plainTransferFromMovesTheExactAmount() public {
        address spender = makeAddr("spender");
        address to = makeAddr("recipient");
        uint256 amount = 123_456_789_012_345_678_901;
        uint256 supply = IGNOT.totalSupply();
        uint256 holderBefore = IGNOT.balanceOf(holder);
        uint256 toBefore = IGNOT.balanceOf(to);
        vm.prank(holder);
        IGNOT.approve(spender, 2 * amount);

        vm.recordLogs();
        vm.prank(spender);
        (bool ok, bytes memory ret) = address(IGNOT).call(abi.encodeCall(IERC20.transferFrom, (holder, to, amount)));
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertTrue(ok);
        // Exactly 32 bytes holding true: the answer StumpBox accepts.
        assertEq(ret, abi.encode(true));
        assertEq(holderBefore - IGNOT.balanceOf(holder), amount);
        assertEq(IGNOT.balanceOf(to) - toBefore, amount);
        assertEq(IGNOT.allowance(holder, spender), amount);
        assertEq(IGNOT.totalSupply(), supply);
        assertEq(logs.length, 1);
        _assertTransfer(logs[0], holder, to, amount);
    }

    function _assertTransfer(Vm.Log memory log, address from, address to, uint256 amount) internal pure {
        assertEq(log.emitter, address(IGNOT));
        assertEq(log.topics.length, 3);
        assertEq(log.topics[0], keccak256("Transfer(address,address,uint256)"));
        assertEq(log.topics[1], bytes32(uint256(uint160(from))));
        assertEq(log.topics[2], bytes32(uint256(uint160(to))));
        assertEq(log.data, abi.encode(amount));
    }
}
