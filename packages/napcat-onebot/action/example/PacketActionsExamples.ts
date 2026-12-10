export const PacketActionsExamples = {
  GetPacketStatus: {
    payload: {},
    response: { status: 'ok' },
  },
  SendPoke: {
    payload: { user_id: '123456789' },
    response: null,
  },
  SetGroupTodo: {
    payload: { group_id: '123456', message_id: '123456789' },
    response: null,
  },
  CompleteGroupTodo: {
    payload: { group_id: '123456', message_id: '123456789' },
    response: null,
  },
  CancelGroupTodo: {
    payload: { group_id: '123456', message_id: '123456789' },
    response: null,
  },
};
