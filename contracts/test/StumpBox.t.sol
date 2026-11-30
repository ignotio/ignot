// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20Like, StumpBox} from "../src/StumpBox.sol";

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external virtual returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        require(balanceOf[from] >= amount, "balance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// Old-style token whose transferFrom returns nothing.
contract SilentToken is MockToken {
    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        require(allowance[from][msg.sender] >= amount && balanceOf[from] >= amount, "no");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        assembly {
            return(0, 0)
        }
    }
}

/// Token that reports failure instead of reverting.
contract FalseToken is MockToken {
    function transferFrom(address, address, uint256) external pure override returns (bool) {
        return false;
    }
}

contract StumpBoxTest is Test {
    MockToken internal token;
    StumpBox internal box;
    address internal sealer = address(0x5EA1);
    address internal alice = address(0xA11CE);
    bytes32 internal constant ID = keccak256("exam-1");
    uint256 internal constant BURN_AMOUNT = 100_000 ether;
    uint256 internal constant MAX = 10;
    bytes internal ct = bytes("-----BEGIN AGE ENCRYPTED FILE-----\nquestion\n-----END AGE ENCRYPTED FILE-----\n");

    function setUp() public {
        token = new MockToken();
        box = new StumpBox(IERC20Like(address(token)), BURN_AMOUNT, MAX, sealer);
        token.mint(alice, 3 * BURN_AMOUNT);
        vm.prank(alice);
        token.approve(address(box), type(uint256).max);
        vm.prank(sealer);
        box.setDeadline(ID, uint64(block.timestamp + 1 hours));
    }

    function test_submitBurnsStraightToDeadAndEmitsTheCiphertext() public {
        vm.expectEmit(true, true, false, true, address(box));
        emit StumpBox.Submitted(ID, alice, keccak256(ct), ct);
        vm.prank(alice);
        box.submit(ID, ct);
        assertEq(token.balanceOf(box.BURN()), BURN_AMOUNT);
        assertEq(token.balanceOf(alice), 2 * BURN_AMOUNT);
        assertEq(token.balanceOf(address(box)), 0);
        assertEq(box.submissions(ID), 1);
    }

    function test_closedBeforeDeadlineIsSetAndAfterItPasses() public {
        vm.prank(alice);
        vm.expectRevert(StumpBox.Closed.selector);
        box.submit(keccak256("other"), ct);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(alice);
        vm.expectRevert(StumpBox.Closed.selector);
        box.submit(ID, ct);
    }

    function test_lengthBounds() public {
        vm.startPrank(alice);
        vm.expectRevert(StumpBox.BadLength.selector);
        box.submit(ID, "");
        vm.expectRevert(StumpBox.BadLength.selector);
        box.submit(ID, new bytes(4097));
        box.submit(ID, new bytes(4096));
        vm.stopPrank();
    }

    function test_noAllowanceMeansNoSubmission() public {
        address bob = address(0xB0B);
        token.mint(bob, BURN_AMOUNT);
        vm.prank(bob);
        vm.expectRevert(StumpBox.BurnFailed.selector);
        box.submit(ID, ct);
        assertEq(box.submissions(ID), 0);
    }

    function test_tokenThatReturnsNothingStillBurns() public {
        SilentToken silent = new SilentToken();
        StumpBox b = new StumpBox(IERC20Like(address(silent)), BURN_AMOUNT, MAX, sealer);
        silent.mint(alice, BURN_AMOUNT);
        vm.prank(alice);
        silent.approve(address(b), BURN_AMOUNT);
        vm.prank(sealer);
        b.setDeadline(ID, uint64(block.timestamp + 1));
        vm.prank(alice);
        b.submit(ID, ct);
        assertEq(silent.balanceOf(b.BURN()), BURN_AMOUNT);
    }

    function test_tokenThatReturnsFalseIsRejected() public {
        FalseToken f = new FalseToken();
        StumpBox b = new StumpBox(IERC20Like(address(f)), BURN_AMOUNT, MAX, sealer);
        vm.prank(sealer);
        b.setDeadline(ID, uint64(block.timestamp + 1));
        vm.prank(alice);
        vm.expectRevert(StumpBox.BurnFailed.selector);
        b.submit(ID, ct);
    }

    function test_constructorChecks() public {
        vm.expectRevert(StumpBox.NotAContract.selector);
        new StumpBox(IERC20Like(address(0x1234)), BURN_AMOUNT, MAX, sealer);
        vm.expectRevert(StumpBox.ZeroValue.selector);
        new StumpBox(IERC20Like(address(token)), 0, MAX, sealer);
        vm.expectRevert(StumpBox.ZeroValue.selector);
        new StumpBox(IERC20Like(address(token)), BURN_AMOUNT, 0, sealer);
        vm.expectRevert(StumpBox.ZeroValue.selector);
        new StumpBox(IERC20Like(address(token)), BURN_AMOUNT, MAX, address(0));
    }

    function test_onlySealerSetsDeadlines() public {
        vm.prank(alice);
        vm.expectRevert(StumpBox.NotSealer.selector);
        box.setDeadline(ID, 0);
        vm.prank(sealer);
        box.setDeadline(ID, 0);
        vm.prank(alice);
        vm.expectRevert(StumpBox.Closed.selector);
        box.submit(ID, ct);
    }

    function test_theLastOpenSecondIsTheOneBeforeTheDeadline() public {
        uint64 d = box.deadline(ID);
        vm.warp(d - 1);
        vm.prank(alice);
        box.submit(ID, ct);
        vm.warp(d);
        vm.prank(alice);
        vm.expectRevert(StumpBox.Closed.selector);
        box.submit(ID, ct);
    }

    function test_aFullExamRefusesBeforeAnythingBurns() public {
        token.mint(alice, MAX * BURN_AMOUNT);
        vm.startPrank(alice);
        for (uint256 i; i < MAX; ++i) {
            box.submit(ID, ct);
        }
        assertEq(box.submissions(ID), MAX);
        uint256 left = token.balanceOf(alice);
        vm.expectRevert(StumpBox.Full.selector);
        box.submit(ID, ct);
        // With the allowance gone the burn would fail, yet the answer is still Full: the cap is checked first.
        token.approve(address(box), 0);
        vm.expectRevert(StumpBox.Full.selector);
        box.submit(ID, ct);
        vm.stopPrank();
        // Moving the deadline does not reset the count.
        vm.prank(sealer);
        box.setDeadline(ID, uint64(block.timestamp + 2 hours));
        vm.prank(alice);
        vm.expectRevert(StumpBox.Full.selector);
        box.submit(ID, ct);
        assertEq(box.submissions(ID), MAX);
        assertEq(token.balanceOf(alice), left);
        assertEq(token.balanceOf(box.BURN()), MAX * BURN_AMOUNT);
    }

    function test_eachExamCountsOnItsOwn() public {
        bytes32 other = keccak256("exam-2");
        vm.prank(sealer);
        box.setDeadline(other, uint64(block.timestamp + 1 hours));
        token.mint(alice, MAX * BURN_AMOUNT);
        vm.startPrank(alice);
        for (uint256 i; i < MAX; ++i) {
            box.submit(ID, ct);
        }
        vm.expectRevert(StumpBox.Full.selector);
        box.submit(ID, ct);
        box.submit(other, ct);
        vm.stopPrank();
        assertEq(box.submissions(ID), MAX);
        assertEq(box.submissions(other), 1);
        assertEq(box.submissions(keccak256("exam-3")), 0);
    }

    function test_ownerRotatesSealerAndHandsOverInTwoSteps() public {
        vm.prank(alice);
        vm.expectRevert(StumpBox.NotOwner.selector);
        box.setSealer(alice);
        vm.expectRevert(StumpBox.ZeroValue.selector);
        box.setSealer(address(0));
        box.setSealer(alice);
        assertEq(box.sealer(), alice);
        vm.prank(sealer);
        vm.expectRevert(StumpBox.NotSealer.selector);
        box.setDeadline(ID, 0);

        address bob = address(0xB0B);
        box.transferOwnership(bob);
        assertEq(box.owner(), address(this));
        vm.prank(alice);
        vm.expectRevert(StumpBox.NotPendingOwner.selector);
        box.acceptOwnership();
        vm.prank(bob);
        box.acceptOwnership();
        assertEq(box.owner(), bob);
        assertEq(box.pendingOwner(), address(0));
        vm.expectRevert(StumpBox.NotOwner.selector);
        box.setSealer(sealer);
    }

    function test_theEventTheRunnerReads() public pure {
        assertEq(StumpBox.Submitted.selector, keccak256("Submitted(bytes32,address,bytes32,bytes)"));
    }

    /// An exam's id on chain is the SHA-256 of its name, as the engine's chain_exam_id makes it
    /// (crates/ignot-core/src/exam.rs). The first two lines pin that rule, the third is the first Stump round.
    function test_examIdIsTheSha256OfTheRoundName() public pure {
        assertEq(sha256("abc"), 0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad);
        assertEq(sha256("pilot-02"), 0x65c55d6722139ad3e04a9d4ccf62285d87d994c7b72a8aa7a42daf26eeef0088);
        assertEq(sha256("stump-2026-12-03"), 0x68f09978734461f6fcf20a4464537e90c83b7a451072b6585fda5a124da1d320);
    }
}
