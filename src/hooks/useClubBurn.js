import { useCallback } from "react";
import { ethers } from "ethers";
import { ARGUS_V2_ADDRESS, ARGUS_V2_CLUB_TOKEN, RPC_URL } from "../config.js";

const ARGUS_V2_BURN_ABI = ["function totalBurned(address) view returns (uint256)"];

// Lifetime CLUB burned through ArgusV2 only. This reads ArgusV2's own burn counter, so CLUB burned
// anywhere else doesn't count.
export function useClubBurn() {
  const getTotalClubBurned = useCallback(async () => {
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    const contract = new ethers.Contract(ARGUS_V2_ADDRESS, ARGUS_V2_BURN_ABI, provider);
    return await contract.totalBurned(ARGUS_V2_CLUB_TOKEN);
  }, []);

  return { getTotalClubBurned };
}
