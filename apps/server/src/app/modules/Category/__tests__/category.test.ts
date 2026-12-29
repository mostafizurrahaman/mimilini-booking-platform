import '../../Booking/__tests__/money-bugs.env'
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { Category } from '@repo/db'
import { categoryValidations } from '../category.validations'
import { categoryServices } from '../category.services'

test('editing only the description leaves isActive alone', () => {
  const parse = (body: object) =>
    categoryValidations.updateCategorySchema.parse({ params: { id: '1' }, body }).body
  assert.equal('isActive' in parse({ description: 'new' }), false)
  assert.equal(parse({ isActive: false }).isActive, false)
  assert.equal(parse({ isActive: 'false' }).isActive, false)
})

test('the public list does not name the admin who created a category', async () => {
  let pipeline = ''
  mock.method(Category, 'aggregate', async (p: unknown) => {
    pipeline = JSON.stringify(p)
    return []
  })
  await categoryServices.getAllCategory({} as any)
  assert.doesNotMatch(pipeline, /createdByEmail|createdByName/)
  await categoryServices.getAllCategory({} as any, true)
  assert.match(pipeline, /createdByEmail/)
})
