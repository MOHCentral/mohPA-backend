import { FeslPacket } from '@mohpa/shared';
import {
  TheaterHandlerContext,
  getPacketString,
  getPacketNumber,
  getPacketTxn,
} from '../types.js';

/**
 * Handles ECNL subsystem command: cancels entry or leaves active game session.
 */
export async function handleEcnl(
  ctx: TheaterHandlerContext
): Promise<Record<string, any> | FeslPacket | void> {
  const { connection, packet, lobbyManager } = ctx;
  const tid = getPacketTxn(packet) || '1';
  const gid = getPacketNumber(packet, 'GID', 0);
  const sessionPid = connection.session?.personaId ? Number(connection.session.personaId) : 0;
  const requestedPid = getPacketNumber(packet, 'PID', sessionPid);
  const reason = getPacketString(packet, 'REASON', 'User cancelled');

  const game = lobbyManager.getGame(gid);
  const isHost = Boolean(game?.hostConnection && game.hostConnection.id === connection.id);
  const targetPid = isHost ? requestedPid : sessionPid;

  if (!targetPid || (!isHost && requestedPid && requestedPid !== sessionPid)) {
    return {
      TID: tid,
      errorContainer: [
        { fieldName: 'PID', fieldError: 'Not authorized to remove this player', fieldErrorCode: 4003 },
      ],
    };
  }

  const removed = lobbyManager.removePlayer(gid, targetPid, reason);

  return {
    TID: tid,
    GID: gid,
    PID: targetPid,
    SUCCESS: removed ? 1 : 0,
  };
}
