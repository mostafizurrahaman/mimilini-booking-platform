/**
 * Contact details, search, admin read receipts, socket disconnect and broadcast preferences.
 *
 * Run from apps/server:
 *   pnpm exec tsx --test --test-force-exit src/app/modules/Chat/__tests__/chat.fix.test.ts
 */
// Must stay the first import: no real database or Stripe key may be reachable.
import '../../Booking/__tests__/money-bugs.env'
import { describe, it, mock, afterEach } from 'node:test'
import assert from 'node:assert'
import { createServer } from 'node:http'
import { Types } from 'mongoose'
import {
  ArtistProfile,
  AuthRoles,
  Booking,
  Chat,
  FcmToken,
  Notification,
  NotificationSettings,
  User,
} from '@repo/db'
import { chatServices } from '../chat.services'
import { disconnectUserSockets, initSocketServer } from '../chat.socket'
import { notificationServices } from '../../Notification/notification.services'

/** A mongoose query stand-in: chainable, and resolves to `value`. */
const query = (value: any) => {
  const q: any = {
    select: () => q,
    lean: () => q,
    sort: () => q,
    skip: () => q,
    limit: () => q,
    then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail),
  }
  return q
}
const fake = (target: any, method: string, impl: (...args: any[]) => any) =>
  mock.method(target, method, impl)
afterEach(() => mock.restoreAll())

const ME = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const CHAT = 'cccccccccccccccccccccccc'
const person = (id: string) => ({
  _id: new Types.ObjectId(id),
  name: 'N',
  email: `${id[0]}@x.co`,
  phone: '+61',
})
const chatDoc = () => ({
  _id: new Types.ObjectId(CHAT),
  chatType: 'normal',
  customer: new Types.ObjectId(ME),
  artist: new Types.ObjectId(OTHER),
  isActive: true,
  messages: [{ _id: new Types.ObjectId(), sender: new Types.ObjectId(OTHER), isRead: false }],
  save: mock.fn(async () => {}),
})

const fakeChatReads = () => {
  fake(Chat, 'findById', async () => chatDoc())
  fake(User, 'find', () => query([person(ME), person(OTHER)]))
  fake(ArtistProfile, 'find', () => query([]))
  fake(Booking, 'findOne', () => query(null))
}

describe('contact details', () => {
  it('hides the other participant email and phone from a client', async () => {
    fakeChatReads()
    const user: any = { _id: ME, role: AuthRoles.CUSTOMER }
    const { chat, messages } = await chatServices.getChatMessages(user, CHAT, {})

    for (const other of [chat.otherParticipant, chat.artist, messages[0]!.sender] as any[]) {
      assert.equal(other.name, 'N')
      assert.ok(!('email' in other) && !('phone' in other))
    }
    assert.equal((chat.customer as any).email, 'a@x.co')
  })

  it('keeps them for an admin', async () => {
    fakeChatReads()
    const admin: any = { _id: 'd'.repeat(24), role: AuthRoles.ADMIN }
    const { chat } = await chatServices.getChatMessages(admin, CHAT, {})
    assert.equal((chat.artist as any).email, 'b@x.co')
  })
})

describe('admin reading a normal chat', () => {
  it('leaves messages unread and saves nothing', async () => {
    const doc = chatDoc()
    fake(Chat, 'findById', async () => doc)
    const result = await chatServices.markChatAsRead(
      { _id: 'd'.repeat(24), role: AuthRoles.ADMIN } as any,
      CHAT
    )
    assert.equal(result.isObserver, true)
    assert.equal(doc.messages[0]!.isRead, false)
    assert.equal(doc.save.mock.callCount(), 0)
  })
})

describe('chat search', () => {
  it('takes special characters literally and ignores the caller', async () => {
    const find = fake(User, 'find', () => query([{ _id: new Types.ObjectId(ME) }]))
    fake(ArtistProfile, 'find', () => query([]))
    const count = fake(Chat, 'countDocuments', async () => 0)
    fake(Chat, 'find', () => query([]))

    await chatServices.getMyConversations({ _id: ME, role: AuthRoles.CUSTOMER } as any, {
      searchTerm: '+61 (',
    })

    const userQuery = find.mock.calls[0]!.arguments[0] as any
    assert.deepEqual(Object.keys(userQuery.$or[0]), ['name'])
    assert.equal(userQuery.$or.length, 1)
    const filter = count.mock.calls[0]!.arguments[0] as any
    assert.deepEqual(filter.$and.at(-1).$or[0], { participants: { $in: [] } })
  })
})

describe('broadcast', () => {
  it('sends no push to users who turned push off', async () => {
    fake(User, 'find', () => query([{ _id: ME }, { _id: OTHER }]))
    fake(User, 'findById', () => query({ name: 'Admin' }))
    fake(Notification, 'insertMany', async () => [])
    fake(NotificationSettings, 'find', () => query([{ user: OTHER }]))
    const tokens = fake(FcmToken, 'find', () => query([]))

    await notificationServices.adminBroadcastNotification('d'.repeat(24), {
      title: 'T',
      message: 'M',
      audience: 'all',
    })
    assert.deepEqual((tokens.mock.calls[0]!.arguments[0] as any).user.$in, [ME])
  })
})

describe('socket disconnect', () => {
  it('targets only that user', () => {
    const io = initSocketServer(createServer())
    const disconnect = mock.fn()
    const room = fake(io, 'in', () => ({ disconnectSockets: disconnect }))
    disconnectUserSockets(ME)
    assert.equal(room.mock.calls[0]!.arguments[0], `user:${ME}`)
    assert.equal(disconnect.mock.callCount(), 1)
    io.close()
  })
})
