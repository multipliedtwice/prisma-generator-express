const { getDMMF } = require('@prisma/internals')
const fs = require('fs')
const path = require('path')

function readSchemaArg() {
  const arg = process.argv[2]
  if (!arg) {
    console.error('Usage: node probe-dmmf.js <path-to-schema.prisma>')
    process.exit(1)
  }
  return fs.readFileSync(path.resolve(arg), 'utf-8')
}

function printRelation(field) {
  console.log('  Relation:', field.name)
  console.log('    type:               ', field.type)
  console.log('    isList:             ', field.isList)
  console.log('    isRequired:         ', field.isRequired)
  console.log('    relationName:       ', field.relationName)
  console.log('    relationFromFields: ', JSON.stringify(field.relationFromFields))
  console.log('    relationToFields:   ', JSON.stringify(field.relationToFields))
}

function printModel(model) {
  console.log('=== Model:', model.name, '===')
  model.fields.filter((field) => field.kind === 'object').forEach(printRelation)
  console.log()
}

async function main() {
  const datamodel = readSchemaArg()
  const dmmf = await getDMMF({ datamodel })
  dmmf.datamodel.models.forEach(printModel)
}

main().catch((err) => { console.error(err); process.exit(1) })