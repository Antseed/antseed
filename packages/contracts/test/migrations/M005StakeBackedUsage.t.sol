// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { AntseedPointsPolicyRegistry } from "../../policies/AntseedPointsPolicyRegistry.sol";
import { AntseedStakeBackedUsagePolicy } from "../../policies/AntseedStakeBackedUsagePolicy.sol";
import { M005DeployStakeBackedUsage } from "../../script/migrations/M005StakeBackedUsage/DeployStakeBackedUsage.s.sol";
import { MockPointsModifier } from "../mocks/MockPointsModifier.sol";
import { StakeBackedAccountingMock, StakeBackedPoolsMock } from "../AntseedStakeBackedUsagePolicy.t.sol";

contract M005StakeBackedUsageTest is Test {
    M005DeployStakeBackedUsage private script;
    StakeBackedAccountingMock private accounting;
    StakeBackedPoolsMock private pools;
    AntseedPointsPolicyRegistry private registry;
    address private owner = address(0xA11CE);
    address private registryOwner = address(0x5AFE);
    address private seller = address(0x5E11E7);
    uint256 private constant AGENT = 7;
    uint256 private constant EPOCH = 40;
    uint256 private constant USD = 1e6;
    uint256 private constant ANTS = 1e18;

    function setUp() public {
        pools = new StakeBackedPoolsMock();
        pools.setAgent(seller, AGENT);
        pools.addStake(AGENT, EPOCH, 1_000_000 * ANTS, 104); // 1M ANTS at max lock
        accounting = new StakeBackedAccountingMock();
        accounting.setSellerPools(pools);
        accounting.setEpoch(EPOCH);
        accounting.setFirstRewardedEpoch(22);
        registry = new AntseedPointsPolicyRegistry(registryOwner);
        accounting.setPointsPolicy(address(registry));
        script = new M005DeployStakeBackedUsage();
    }

    function config() private view returns (M005DeployStakeBackedUsage.Config memory) {
        return M005DeployStakeBackedUsage.Config({
            chainId: block.chainid,
            usageAccounting: address(accounting),
            pointsPolicyRegistry: address(registry),
            owner: owner,
            deploymentNonce: vm.getNonce(owner),
            pointsPerAnts: 45_000,
            buyerBpsAboveCap: 1_000,
            commitmentEpochs: 20
        });
    }

    function test_deploysConfiguresAndRepeatsAsANoOp() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        AntseedStakeBackedUsagePolicy policy = script.runWith(settings);
        assertEq(address(policy), vm.computeCreateAddress(owner, settings.deploymentNonce));
        assertEq(address(policy.usageAccounting()), address(accounting));
        assertEq(policy.firstRewardedEpoch(), 22);
        assertEq(policy.owner(), owner);
        assertEq(policy.pendingOwner(), address(0));
        assertEq(policy.pointsPerAnts(), 45_000);
        assertEq(policy.buyerBpsAboveCap(), 1_000);
        assertEq(policy.commitmentEpochs(), 20);
        // Deploy, then three settings.
        assertEq(vm.getNonce(owner), settings.deploymentNonce + 4);

        AntseedStakeBackedUsagePolicy again = script.runWith(settings);
        assertEq(address(again), address(policy));
        assertEq(vm.getNonce(owner), settings.deploymentNonce + 4, "a repeat sends nothing");
    }

    function test_runReadsEnvironment() public {
        vm.setEnv("EXPECTED_CHAIN_ID", vm.toString(block.chainid));
        vm.setEnv("STAKE_BACKED_USAGE_ACCOUNTING", vm.toString(address(accounting)));
        vm.setEnv("STAKE_BACKED_POINTS_POLICY_REGISTRY", vm.toString(address(registry)));
        vm.setEnv("STAKE_BACKED_OWNER", vm.toString(owner));
        vm.setEnv("STAKE_BACKED_DEPLOYMENT_NONCE", vm.toString(vm.getNonce(owner)));
        vm.setEnv("STAKE_BACKED_POINTS_PER_ANTS", "50000");
        vm.setEnv("STAKE_BACKED_BUYER_BPS_ABOVE_CAP", "1000");
        vm.setEnv("STAKE_BACKED_COMMITMENT_EPOCHS", "15");
        AntseedStakeBackedUsagePolicy policy = script.run();
        assertEq(policy.pointsPerAnts(), 50_000);
        assertEq(policy.buyerBpsAboveCap(), 1_000);
        assertEq(policy.commitmentEpochs(), 15);
    }

    function test_finishesTheSettingsAfterADeployOnly() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        vm.prank(owner);
        AntseedStakeBackedUsagePolicy policy = new AntseedStakeBackedUsagePolicy(address(accounting), owner);
        assertEq(policy.pointsPerAnts(), 0);
        assertEq(address(script.runWith(settings)), address(policy));
        assertEq(policy.pointsPerAnts(), 45_000);
        assertEq(policy.buyerBpsAboveCap(), 1_000);
        assertEq(policy.commitmentEpochs(), 20);
    }

    function test_keepsTheDefaultWindowWithoutATransaction() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        settings.commitmentEpochs = 10;
        AntseedStakeBackedUsagePolicy policy = script.runWith(settings);
        assertEq(policy.commitmentEpochs(), 10);
        assertEq(vm.getNonce(owner), settings.deploymentNonce + 3);
    }

    function test_rejectsChangedNonceRatherThanDeployingElsewhere() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        vm.setNonce(owner, uint64(settings.deploymentNonce + 1));
        vm.expectRevert(bytes("M005: deployment nonce changed"));
        script.runWith(settings);
    }

    function test_rejectsWrongChain() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        settings.chainId = block.chainid + 1;
        vm.expectRevert(bytes("M005: wrong chain"));
        script.runWith(settings);
    }

    function test_rejectsAPointsRegistryTheAccountingDoesNotUse() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        settings.pointsPolicyRegistry = address(new AntseedPointsPolicyRegistry(registryOwner));
        vm.expectRevert(bytes("M005: wrong points policy registry"));
        script.runWith(settings);
    }

    function test_rejectsMissingUsageAccounting() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        settings.usageAccounting = address(0xDEAD);
        vm.expectRevert(bytes("M005: missing usage accounting"));
        script.runWith(settings);
    }

    function test_rejectsAZeroRate() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        settings.pointsPerAnts = 0;
        vm.expectRevert(bytes("M005: points per ANTS must be set"));
        script.runWith(settings);
    }

    function test_rejectsABuyerShareAboveAllOfIt() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        settings.buyerBpsAboveCap = 10_001;
        vm.expectRevert(bytes("M005: buyer share above 100%"));
        script.runWith(settings);
    }

    function test_rejectsACommitmentWindowAtTheMaxLock() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        settings.commitmentEpochs = 104;
        vm.expectRevert(bytes("M005: commitment epochs not below the max lock"));
        script.runWith(settings);
    }

    function test_rejectsAPendingOwnershipTransfer() public {
        M005DeployStakeBackedUsage.Config memory settings = config();
        AntseedStakeBackedUsagePolicy policy = script.runWith(settings);
        vm.prank(owner);
        policy.transferOwnership(registryOwner);
        vm.expectRevert(bytes("M005: pending ownership transfer"));
        script.runWith(settings);
    }

    function test_registersNothingAndCapsOnceTheRegistryOwnerAppendsIt() public {
        address wash = address(new MockPointsModifier(10_000, 10_000, false));
        vm.prank(registryOwner);
        registry.registerPolicy(wash);

        AntseedStakeBackedUsagePolicy policy = script.runWith(config());
        assertEq(registry.policyCount(), 1, "M005 does not register the policy");
        (uint256 cap,) = policy.pointsCap(seller);
        assertEq(cap, type(uint256).max, "not last in the registry: no cap");

        // The manual step: appended last, it caps from the next settlement, counting the epoch's
        // points booked before it was registered.
        vm.prank(registryOwner);
        registry.registerPolicy(address(policy));
        assertEq(registry.policyAt(1), address(policy));
        (cap,) = policy.pointsCap(seller);
        assertEq(cap, 45_000 * USD, "1M committed ANTS at $0.045");
        accounting.setUsage(EPOCH, AGENT, 60_000 * USD);
        (uint256 sellerPoints, uint256 buyerPoints) =
            policy.points(bytes32(0), address(0xB0B), seller, 1_000 * USD, 1_000 * USD);
        assertEq(sellerPoints, 0);
        assertEq(buyerPoints, 100 * USD, "buyers keep 10% above the cap");
    }

    /// The README's recipes: a modifier appended after the policy switches the cap off; removing the
    /// policy and registering it again after the new one brings it back; removing an earlier one
    /// keeps it last.
    function test_theReadmeRecipesKeepThePolicyLast() public {
        AntseedStakeBackedUsagePolicy policy = script.runWith(config());
        address wash = address(new MockPointsModifier(10_000, 10_000, false));
        address added = address(new MockPointsModifier(10_000, 10_000, false));
        vm.startPrank(registryOwner);
        registry.registerPolicy(wash);
        registry.registerPolicy(address(policy));
        (uint256 cap,) = policy.pointsCap(seller);
        assertEq(cap, 45_000 * USD);

        registry.registerPolicy(added); // the trap: a plain append
        (cap,) = policy.pointsCap(seller);
        assertEq(cap, type(uint256).max, "not last: the cap is off");

        registry.removePolicy(address(policy)); // the recipe
        registry.registerPolicy(address(policy));
        assertEq(registry.policyAt(registry.policyCount() - 1), address(policy));
        (cap,) = policy.pointsCap(seller);
        assertEq(cap, 45_000 * USD, "last again: capped");

        registry.removePolicy(wash); // removing an earlier modifier keeps the order
        assertEq(registry.policyAt(registry.policyCount() - 1), address(policy));
        (cap,) = policy.pointsCap(seller);
        assertEq(cap, 45_000 * USD);
        vm.stopPrank();
    }
}
