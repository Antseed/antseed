// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";
import { AntseedPoolPowerCapPolicy } from "../../policies/AntseedPoolPowerCapPolicy.sol";
import { M006DeployPoolPowerCap } from "../../script/migrations/M006PoolPowerCap/DeployPoolPowerCap.s.sol";
import { PowerCapPoolsMock } from "../AntseedPoolPowerCapPolicy.t.sol";

/// Stand-in for AntseedUsageAccounting: its seller pools and pool weight policy slot.
contract PowerCapAccountingMock {
    address public sellerPools;
    address public poolWeightPolicy;
    address public owner;

    constructor(address sellerPools_, address owner_) {
        sellerPools = sellerPools_;
        owner = owner_;
    }

    function setPoolWeightPolicy(address policy) external {
        require(msg.sender == owner, "not owner");
        poolWeightPolicy = policy;
    }
}

contract M006PoolPowerCapTest is Test {
    M006DeployPoolPowerCap private script;
    PowerCapPoolsMock private pools;
    PowerCapAccountingMock private accounting;
    address private deployer = address(0xD3);
    address private safe = address(0x5AFE);
    uint256 private constant EPOCH = 40;
    uint256 private constant OFF = 10_000;

    function setUp() public {
        pools = new PowerCapPoolsMock();
        pools.setEpoch(EPOCH);
        pools.setTotal(EPOCH, 1_000);
        pools.setTotal(EPOCH + 1, 1_000);
        accounting = new PowerCapAccountingMock(address(pools), safe);
        script = new M006DeployPoolPowerCap();
    }

    function config() private view returns (M006DeployPoolPowerCap.Config memory) {
        return M006DeployPoolPowerCap.Config({
            chainId: block.chainid,
            usageAccounting: address(accounting),
            sellerPools: address(pools),
            deployer: deployer,
            owner: safe,
            deploymentNonce: vm.getNonce(deployer),
            maxPoolShareBps: OFF
        });
    }

    function test_deploysOwnedBySafeAndRepeatsAsANoOp() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        AntseedPoolPowerCapPolicy policy = script.runWith(settings);
        assertEq(address(policy), vm.computeCreateAddress(deployer, settings.deploymentNonce));
        assertEq(address(policy.sellerPools()), address(pools));
        assertEq(policy.owner(), safe, "the owner is set in the constructor");
        assertEq(policy.pendingOwner(), address(0));
        assertEq(policy.maxPoolShareBps(EPOCH), OFF);
        // One deploy, no settings transaction.
        assertEq(vm.getNonce(deployer), settings.deploymentNonce + 1);
        assertEq(vm.getNonce(safe), 0);

        AntseedPoolPowerCapPolicy again = script.runWith(settings);
        assertEq(address(again), address(policy));
        assertEq(vm.getNonce(deployer), settings.deploymentNonce + 1, "a repeat sends nothing");
    }

    function test_theDeployerMayAlsoBeTheOwner() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        settings.owner = deployer;
        AntseedPoolPowerCapPolicy policy = script.runWith(settings);
        assertEq(policy.owner(), deployer);
        assertEq(vm.getNonce(deployer), settings.deploymentNonce + 1);
    }

    function test_deploysWithACappedShare() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        settings.maxPoolShareBps = 3_000;
        AntseedPoolPowerCapPolicy policy = script.runWith(settings);
        assertEq(policy.maxPoolShareBps(EPOCH), 3_000);
    }

    function test_runReadsEnvironment() public {
        vm.setEnv("EXPECTED_CHAIN_ID", vm.toString(block.chainid));
        vm.setEnv("POOL_POWER_CAP_USAGE_ACCOUNTING", vm.toString(address(accounting)));
        vm.setEnv("POOL_POWER_CAP_SELLER_POOLS", vm.toString(address(pools)));
        vm.setEnv("POOL_POWER_CAP_DEPLOYER", vm.toString(deployer));
        vm.setEnv("POOL_POWER_CAP_OWNER", vm.toString(safe));
        vm.setEnv("POOL_POWER_CAP_DEPLOYMENT_NONCE", vm.toString(vm.getNonce(deployer)));
        vm.setEnv("POOL_POWER_CAP_SHARE_BPS", "10000");
        AntseedPoolPowerCapPolicy policy = script.run();
        assertEq(policy.owner(), safe);
        assertEq(policy.maxPoolShareBps(EPOCH), OFF);
    }

    function test_rejectsChangedNonceRatherThanDeployingElsewhere() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        vm.setNonce(deployer, uint64(settings.deploymentNonce + 1));
        vm.expectRevert(bytes("M006: deployment nonce changed"));
        script.runWith(settings);
    }

    function test_rejectsWrongChain() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        settings.chainId = block.chainid + 1;
        vm.expectRevert(bytes("M006: wrong chain"));
        script.runWith(settings);
    }

    function test_rejectsMissingUsageAccounting() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        settings.usageAccounting = address(0xDEAD);
        vm.expectRevert(bytes("M006: missing usage accounting"));
        script.runWith(settings);
    }

    function test_rejectsMissingSellerPools() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        settings.sellerPools = address(0xDEAD);
        vm.expectRevert(bytes("M006: missing seller pools"));
        script.runWith(settings);
    }

    function test_rejectsSellerPoolsTheAccountingDoesNotUse() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        settings.sellerPools = address(new PowerCapPoolsMock());
        vm.expectRevert(bytes("M006: wrong seller pools"));
        script.runWith(settings);
    }

    function test_rejectsAMissingOwner() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        settings.owner = address(0);
        vm.expectRevert(bytes("M006: missing owner"));
        script.runWith(settings);
    }

    function test_rejectsAShareOutOfRange() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        settings.maxPoolShareBps = 0;
        vm.expectRevert(bytes("M006: share out of range"));
        script.runWith(settings);
        settings.maxPoolShareBps = 10_001;
        vm.expectRevert(bytes("M006: share out of range"));
        script.runWith(settings);
    }

    function test_rejectsAShareChangedSinceTheDeploy() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        AntseedPoolPowerCapPolicy policy = script.runWith(settings);
        vm.prank(safe);
        policy.setMaxPoolShareBps(3_000);
        pools.setEpoch(EPOCH + 1);
        vm.expectRevert(bytes("M006: wrong max pool share"));
        script.runWith(settings);
    }

    function test_rejectsAPendingOwnershipTransfer() public {
        M006DeployPoolPowerCap.Config memory settings = config();
        AntseedPoolPowerCapPolicy policy = script.runWith(settings);
        vm.prank(safe);
        policy.transferOwnership(deployer);
        vm.expectRevert(bytes("M006: pending ownership transfer"));
        script.runWith(settings);
    }

    /// The README's activation: deployed off, installed on accounting with no effect, then switched
    /// on from the next epoch, so no epoch is weighted two ways; and switched off the same way.
    function test_theReadmeActivationNeverSplitsAnEpoch() public {
        AntseedPoolPowerCapPolicy policy = script.runWith(config());
        assertEq(accounting.poolWeightPolicy(), address(0), "M006 does not set the policy on accounting");

        vm.prank(safe);
        accounting.setPoolWeightPolicy(address(policy));
        assertEq(accounting.poolWeightPolicy(), address(policy));
        // 600 of 1,000: at 30% the ceiling would be 400 x 30/70 = 171.
        assertEq(policy.poolWeight(1, EPOCH, 600), 600, "installed off: raw power");

        vm.prank(safe);
        policy.setMaxPoolShareBps(3_000);
        assertEq(policy.poolWeight(1, EPOCH, 600), 600, "the current epoch keeps raw power");
        assertEq(policy.poolWeight(1, EPOCH + 1, 600), 171, "capped from the next epoch");

        pools.setEpoch(EPOCH + 1);
        pools.setTotal(EPOCH + 2, 1_000);
        vm.prank(safe);
        policy.setMaxPoolShareBps(OFF);
        assertEq(policy.poolWeight(1, EPOCH + 1, 600), 171, "switching off also waits for the next epoch");
        assertEq(policy.poolWeight(1, EPOCH + 2, 600), 600);

        vm.prank(safe);
        accounting.setPoolWeightPolicy(address(0));
        assertEq(accounting.poolWeightPolicy(), address(0));
    }
}
