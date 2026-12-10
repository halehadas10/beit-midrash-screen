#!/bin/bash
# Upload latest GitHub release APK + version to the worker KV (update channel for the TV app).
set -e
A=4e8c6d49d31f0153a3dbe5693c079ab9; NS=0dc515848969488fba1121386e161dbf
CF=$(cat /tmp/cf2-tok2); GH=$(cat /tmp/hh-tok2)
NAME=$(curl -s -H "Authorization: Bearer $GH" "https://api.github.com/repos/halehadas10/beit-midrash-screen/releases/latest" | jq -r .name)
V=$(echo "$NAME" | grep -oE '1\.0\.[0-9]+' | grep -oE '[0-9]+$')
curl -sL -o /tmp/bms-rel.apk "https://github.com/halehadas10/beit-midrash-screen/releases/latest/download/BeitMidrashScreen.apk"
curl -s -X PUT -H "Authorization: Bearer $CF" -H "content-type: application/octet-stream" --data-binary @/tmp/bms-rel.apk "https://api.cloudflare.com/client/v4/accounts/$A/storage/kv/namespaces/$NS/values/app:apk" | jq -c '{success,errors}'
curl -s -X PUT -H "Authorization: Bearer $CF" -H "content-type: text/plain" --data-binary "{\"version\":$V,\"name\":\"1.0.$V\"}" "https://api.cloudflare.com/client/v4/accounts/$A/storage/kv/namespaces/$NS/values/app:version" | jq -c '{success,errors}'
echo "pushed version $V"
