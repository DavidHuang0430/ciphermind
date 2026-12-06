import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const deployed = await hre.deployments.deploy("CipherMind", { from: deployer, log: true });
  console.log(`CipherMind contract: ${deployed.address}`);
};
export default func;
func.id = "deploy_cipherMind";
func.tags = ["CipherMind"];
