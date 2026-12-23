set -eu
release_tag='v1-09f0edb91939-20261012T135334'
case "$release_tag" in v1-*) ;; *) exit 2;; esac
release="/opt/mytravel/releases/$release_tag"
rollback="/opt/mytravel/rollback/$release_tag"
previous="$(cat "$rollback/previous-release.txt")"
case "$previous" in /opt/mytravel/releases/*) ;; *) exit 2;; esac
test -f "$previous/apps/api/dist/index.js"
test -f "$rollback/travel.sqlite"
test -f "$rollback/env.before"
systemctl stop mytravel.service
install -d -m 700 "$rollback/failed-v1"
cp -a /etc/mytravel/env "$rollback/failed-v1/env"
for database_file in travel.sqlite travel.sqlite-wal travel.sqlite-shm; do
  if [ -f "/var/lib/mytravel/$database_file" ]; then
    cp -a "/var/lib/mytravel/$database_file" "$rollback/failed-v1/$database_file"
  fi
done
cp -a "$rollback/env.before" /etc/mytravel/env
cp "$rollback/travel.sqlite" /var/lib/mytravel/travel.sqlite.rollback
chown mytravel:mytravel /var/lib/mytravel/travel.sqlite.rollback
chmod 640 /var/lib/mytravel/travel.sqlite.rollback
rm -f /var/lib/mytravel/travel.sqlite-wal /var/lib/mytravel/travel.sqlite-shm
mv -f /var/lib/mytravel/travel.sqlite.rollback /var/lib/mytravel/travel.sqlite
if [ -e /opt/mytravel/current-next ] || [ -L /opt/mytravel/current-next ]; then
  test -L /opt/mytravel/current-next
  rm -- /opt/mytravel/current-next
fi
ln -s "$previous" /opt/mytravel/current-next
mv -Tf /opt/mytravel/current-next /opt/mytravel/current
systemctl start mytravel.service
curl --fail --silent --max-time 5 --retry 5 --retry-delay 1 --retry-connrefused http://127.0.0.1:3100/api/v1/health/live >/dev/null
printf 'ROLLED_BACK_DB_ENV_RELEASE_V1_MEDIA_PRESERVED\n'
