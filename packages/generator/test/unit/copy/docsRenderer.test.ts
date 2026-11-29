import { describe, expect, it } from 'vitest'
import { isPlaygroundAvailable, renderDocs, type DocsModelContext } from '../../../src/copy/docsRenderer'

const context: DocsModelContext = {
  fields: [
    { name: 'id', kind: 'scalar', type: 'String', isList: false, isRequired: true, hasDefaultValue: true, isUpdatedAt: false, documentation: null, isId: true, isUnique: false },
    { name: 'name', kind: 'scalar', type: 'String', isList: false, isRequired: true, hasDefaultValue: false, isUpdatedAt: false, documentation: null, isId: false, isUnique: false },
    { name: 'tags', kind: 'scalar', type: 'String', isList: true, isRequired: true, hasDefaultValue: false, isUpdatedAt: false, documentation: null, isId: false, isUnique: false },
    { name: 'orderItems', kind: 'object', type: 'OrderItem', isList: true, isRequired: true, hasDefaultValue: false, isUpdatedAt: false, documentation: null, isId: false, isUnique: false },
  ],
  enums: [],
  compoundId: null,
  compoundUniques: [],
  exampleValues: { id: 'id-1', name: 'Example' },
}

describe('generated model documentation', () => {
  it('renders enabled read alternatives and escaped model details', () => {
    const html = renderDocs('Plant', { enableAll: true, docsTitle: '<CMS & API>' }, context)
    expect(html).toContain('&lt;CMS &amp; API&gt;')
    expect(html).toContain('findMany (POST)')
    expect(html).toContain('scalar-list')
    expect(html).toContain('relation-list')
    expect(html).toContain('hasEvery')
    expect(html).toContain('some')
  })

  it('honors disabled post reads and the non-returning write strategy', () => {
    const html = renderDocs('Plant', { enableAll: true, disablePostReads: true }, context, 'throwOnNonReturning')
    expect(html).not.toContain('findMany (POST)')
    expect(html).toContain('writeStrategy="throwOnNonReturning"')
    expect(isPlaygroundAvailable({ queryBuilder: false })).toBe(false)
  })
})
