// The wallet's REAL chain, asked of the wallet itself. AppKit's own chainId can't be trusted for this: with
// a single configured network it keeps reporting Electroneum even when MetaMask's per-site network is
// something else (e.g. BNB Chain), and a transaction would then be prompted on that other chain.

/** Chain id the wallet is on right now. */
export async function walletChainId(walletProvider) {
  const hex = await walletProvider.request({ method: "eth_chainId" });
  return Number(BigInt(hex));
}

/** Switch the wallet to `network` (a viem/AppKit chain object), adding it first if the wallet doesn't
 *  know it yet (EIP-3326 error 4902). */
export async function switchWalletToElectroneum(walletProvider, network) {
  const chainId = "0x" + Number(network.id).toString(16);
  try {
    await walletProvider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (e) {
    const code = e?.code ?? e?.data?.originalError?.code;
    if (code !== 4902 && !/unrecognized chain|not been added|unknown chain/i.test(String(e?.message))) throw e;
    await walletProvider.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId,
        chainName: network.name,
        nativeCurrency: network.nativeCurrency,
        rpcUrls: network.rpcUrls.default.http,
        blockExplorerUrls: [network.blockExplorers.default.url],
      }],
    });
  }
}
