import { FeslPacket } from '@mohpa/shared';
import {
  TheaterHandlerContext,
  getPacketString,
  getPacketNumber,
  getPacketTxn,
} from '../types.js';

/**
 * Handles EGAM subsystem command: handles client game entry requests.
 */
export async function handleEgam(
  ctx: TheaterHandlerContext
): Promise<Record<string, any> | FeslPacket | void> {
  const { connection, packet, lobbyManager } = ctx;
  const tid = getPacketTxn(packet) || '1';
  const gid = getPacketNumber(packet, 'GID', 0);
  // Derive player identity exclusively from authenticated session; always generate ticket server-side
  const session = connection.session;
  if (!session) {
    return {
      TID: tid,
      errorContainer: [
        { fieldName: 'LKEY', fieldError: 'Not authenticated', fieldErrorCode: 2001 },
      ],
    };
  }
  const pid = session.personaId
    ? Number(session.personaId)
    : session.userId
      ? Number(session.userId) * 100 + 1
      : 0;
  const name = session.personaName || session.username;
  const team = getPacketNumber(packet, 'TEAM', 0);

  try {
    const result = await lobbyManager.enterGame(gid, connection, {
      pid: pid || undefined,
      name: name || undefined,
      team,
    });

    return {
      TID: tid,
      GID: result.gid,
      LID: result.lid,
      IP: result.ip,
      PORT: result.port,
      TICKET: result.ticket,
      SLOT: result.slot,
      PID: result.pid,
      NAME: `"${result.name}"`,
    };
  } catch (err) {
    return {
      TID: tid,
      errorContainer: [
        {
          fieldName: 'GID',
          fieldError: (err as Error).message || 'Failed to enter game session',
          fieldErrorCode: 4005,
        },
      ],
    };
  }
}
