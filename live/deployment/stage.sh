set -eu
release_tag='v1-09f0edb91939-20261012T135334'
case "$release_tag" in v1-*) ;; *) exit 2;; esac
release="/opt/mytravel/releases/$release_tag"
test -d "$release/apps/api/dist"
test -f "$release/release.json"
cd "$release"
npm ci --omit=dev --workspace @mytravel/api --workspace @mytravel/shared --include-workspace-root=false --no-audit --no-fund
chmod -R a+rX "$release"
qa="/opt/mytravel/qa/$release_tag"
install -d -m 755 /opt/mytravel/qa
install -d -m 750 -o mytravel -g mytravel "$qa"
MYTRAVEL_QA_DIR="$qa" runuser -u mytravel --preserve-environment -- node --input-type=module <<'NODE'
import Database from 'better-sqlite3';
import {openDatabase} from './apps/api/dist/db/database.js';
const source=new Database('/var/lib/mytravel/travel.sqlite',{readonly:true});
await source.backup(process.env.MYTRAVEL_QA_DIR+'/travel.sqlite');
source.close();
const candidate=openDatabase(process.env.MYTRAVEL_QA_DIR+'/travel.sqlite');
const integrity=candidate.sqlite.pragma('integrity_check',{simple:true});
const foreignKeys=candidate.sqlite.pragma('foreign_key_check');
if(integrity!=='ok'||foreignKeys.length)throw Error('Candidate migration rejected');
console.log(JSON.stringify({candidateIntegrity:integrity,foreignKeyErrors:foreignKeys.length,productionDatabaseUntouched:true}));
candidate.close();
NODE
printf 'RELEASE_STAGED_WITHOUT_SWITCH\n'
