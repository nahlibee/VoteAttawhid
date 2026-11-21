#!/bin/sh
# Creates the HTTPS certificate for this laptop's current network addresses.
# Run it again whenever the laptop's address changes (new Wi-Fi network).
set -e
cd "$(dirname "$0")"
mkdir -p certs
cd certs

# Our own small certificate authority, created once. Importing ca.pem into a
# browser removes the "not private" warning on that device. It can only vouch for
# local network addresses, so even a stolen key cannot impersonate a real website.
if [ ! -f ca.pem ] || [ ! -f ca-key.pem ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
    -keyout ca-key.pem -out ca.pem -subj "/CN=VoteAttawhid Local CA" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -addext "nameConstraints=critical,permitted;DNS:localhost,permitted;DNS:local,permitted;IP:127.0.0.0/255.0.0.0,permitted;IP:10.0.0.0/255.0.0.0,permitted;IP:100.64.0.0/255.192.0.0,permitted;IP:172.16.0.0/255.240.0.0,permitted;IP:192.168.0.0/255.255.0.0" 2>/dev/null
  echo "Created certificate authority: certs/ca.pem"
fi

SAN="DNS:localhost,IP:127.0.0.1"
for ip in $(ip -4 -o addr show scope global | awk '{print $4}' | cut -d/ -f1); do
  case "$ip" in
    10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) SAN="$SAN,IP:$ip" ;;
    *) echo "Skipped public address $ip: this certificate is for the local network." ;;
  esac
done
[ -n "$1" ] && SAN="$SAN,$1"

openssl req -newkey rsa:2048 -nodes -keyout key.pem -out server.csr -subj "/CN=VoteAttawhid" 2>/dev/null
printf 'subjectAltName=%s\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$SAN" > ext.cnf
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial \
  -days 365 -out cert.pem -extfile ext.cnf 2>/dev/null
rm -f server.csr ext.cnf
chmod 600 key.pem ca-key.pem

echo "Certificate created for: $SAN"
echo "Restart the app: node server.js"
