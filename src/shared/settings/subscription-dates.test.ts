import { expect, it } from 'vitest'
import { subscriptionEndExclusive, subscriptionOrder } from './subscription-dates'

it('keeps the entire paid UTC day and breaks ties by saved generation order across rotation', () => {
  for (const date of [
    '1900-02-29',
    '2027-02-29',
    '2028-04-31',
    '2028-02-00',
    '2028-13-01',
    '0000-01-01',
    '2028-2-29',
    '2028-02-29T00:00Z',
    '2028-02-29 ',
    ''
  ]) {
    expect(subscriptionEndExclusive(date)).toBeUndefined()
  }
  const midnight = Date.UTC(2028, 2, 1)
  expect(subscriptionEndExclusive('2000-02-29')).toBe(Date.UTC(2000, 2, 1))
  expect(subscriptionEndExclusive('2028-02-29')).toBe(midnight)
  const accounts = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, createdAt: 1 }))
  const dates = {
    codex: [
      { id: 'c', createdAt: 1, date: '2028-02-29' },
      { id: 'a', createdAt: 1, date: '2028-02-29' },
      { id: 'b', createdAt: 1, date: '2028-03-01' },
      { id: 'e', createdAt: 0, date: '2028-02-29' }
    ]
  }
  const before = subscriptionOrder(dates, 'codex', accounts, midnight - 1)
  expect(before.ids).toEqual(['a', 'c', 'b'])
  expect(before.arrange(accounts.toReversed()).map((a) => a.id)).toEqual(['a', 'c', 'b', 'e', 'd'])
  expect(subscriptionOrder(dates, 'codex', accounts, midnight).ids).toEqual(['b'])
  expect(subscriptionOrder(dates, 'claude', accounts, midnight - 1).ids).toEqual([])
})
