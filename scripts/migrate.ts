// Create/update the tables. With DATABASE_URL in .env this changes the LIVE Supabase database.
//   npm run db:migrate            apply new migrations
//   npm run db:migrate -- --check list what has and hasn't run, change nothing

import { openLocal, MIGRATIONS } from '../src/db/local.ts'
import { migrationStatus } from '../src/db/migrate.ts'

const check = process.argv.includes('--check')
const { db, applied, where } = await openLocal({ migrateNow: !check })
console.log(`Database: ${where}`)
if (check) {
  for (const m of await migrationStatus(db, MIGRATIONS))
    console.log(`${m.applied ? '  done   ' : '  NOT RUN'} ${m.name}`)
} else console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Nothing new to apply.')
process.exit(0)
