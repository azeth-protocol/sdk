import { encodePacked, type Hex } from 'viem';

/** ModeCode for CALLTYPE_SINGLE (0x00) + EXECTYPE_DEFAULT (0x00) + padding.
 *  Layout: [1 byte callType][1 byte execType][4 bytes unused][4 bytes context][22 bytes payload]
 *  Matches ModeLib.encodeSimpleSingle() in Solidity. */
export function encodeSimpleSingle(): Hex {
  return '0x0000000000000000000000000000000000000000000000000000000000000000';
}

/** Encode a single execution target: abi.encodePacked(target, value, callData).
 *  Matches ExecutionLib.encodeSingle() in Solidity. */
export function encodeSingleExecution(
  target: `0x${string}`,
  value: bigint,
  callData: Hex,
): Hex {
  return encodePacked(
    ['address', 'uint256', 'bytes'],
    [target, value, callData],
  );
}
