# Wallet mobile-ID credentials (Terraform)

Creates the Secrets Manager entries for verifying a member's name and birthdate
from a wallet mobile ID (issue #2). Terraform only creates empty secrets; you
fill them in, so private keys never live in code or Terraform state (the one
exception is the generated `request-state-key`).

> **Heads up:** vendor portals, program names and URLs change often, and some
> programs are invitation-only. The links below are the best known starting
> points, but if a page has moved, search the vendor's developer site for the
> program name in quotes. Approval is never guaranteed, so start Apple first
> (longest lead).

Secret names below are relative to `lodge104/registration/wallet-id/`.

## Step 1. Create the empty secrets

```sh
cd terraform/wallet-id
terraform init
terraform apply
```

Check them in the AWS console:
<https://console.aws.amazon.com/secretsmanager/home?region=us-east-1>

## Step 2. Make a reader key and CSR for each vendor

Do this on your own machine, in a scratch folder that is **not** in the repo.
Each vendor trusts only its own reader certificate, so make one key per vendor.

```sh
mkdir ./wallet-keys && cd ./wallet-keys
for v in apple google samsung; do
  openssl ecparam -name prime256v1 -genkey -noout -out $v-reader.key
  openssl req -new -key $v-reader.key -out $v-reader.csr \
    -subj "/C=US/O=Lodge 104/CN=registration.lodge104.net"
done
ls
```

You now have `apple-reader.key`/`.csr`, `google-reader.key`/`.csr` and
`samsung-reader.key`/`.csr`. Keep the `.key` files private.

## Step 3. Apple (Verify with Wallet on the Web)

1. Get a D-U-N-S number for the organization if you do not have one. Look it up
   or request one: <https://developer.apple.com/enroll/duns-lookup/>
2. Sign in or enroll the organization in Apple Business:
   <https://business.apple.com>
3. Enroll in the Apple Developer Program (needed for the Team ID):
   <https://developer.apple.com/programs/enroll/>
4. Read the program overview and apply for "Verify with Wallet" on the web. The
   starting point is the developer documentation:
   <https://developer.apple.com/documentation/IdentityDocumentServices/Requesting-a-mobile-document-on-the-web>
   Describe the use case: confirming a Scouting member's identity to look up
   their registration. Expect a review period.
5. Once approved, in the developer account (<https://developer.apple.com/account>)
   create the **Merchant ID** and register the domain `registration.lodge104.net`.
6. Upload `apple-reader.csr` when asked for the reader certificate, then download
   the issued certificate.
7. Note your **Team ID**: <https://developer.apple.com/account> → Membership details.
8. Store the values (convert the downloaded certificate to PEM first if it is a
   `.cer`: `openssl x509 -inform der -in reader.cer -out apple-reader.pem`):

```sh
P=lodge104/registration/wallet-id/apple
aws secretsmanager put-secret-value --secret-id $P/reader-certificate --secret-string file://apple-reader.pem
aws secretsmanager put-secret-value --secret-id $P/reader-private-key --secret-string file://apple-reader.key
aws secretsmanager put-secret-value --secret-id $P/merchant-config --secret-string \
  '{"merchantId":"YOUR_MERCHANT_ID","teamIdentifier":"YOUR_TEAM_ID","origin":"https://registration.lodge104.net"}'
```

## Step 4. Google (Google Wallet / Chrome on Android)

1. Chrome's Digital Credentials API overview (no key needed for basic use):
   <https://developer.chrome.com/docs/identity/digital-credentials>
2. Create or sign in to the Google Pay & Wallet Console:
   <https://pay.google.com/business/console>
3. Open the Google Wallet developer documentation and find the **ID verifier**
   (accepting digital IDs) program and its registration form:
   <https://developers.google.com/wallet>
   Register the domain `registration.lodge104.net` and submit
   `google-reader.csr` (or the reader certificate details the form requests).
4. Download the issued certificate (include the chain if given) as PEM.
5. Store the values:

```sh
P=lodge104/registration/wallet-id/google
aws secretsmanager put-secret-value --secret-id $P/reader-certificate --secret-string file://google-reader.pem
aws secretsmanager put-secret-value --secret-id $P/reader-private-key --secret-string file://google-reader.key
aws secretsmanager put-secret-value --secret-id $P/verifier-config --secret-string \
  '{"verifierId":"YOUR_VERIFIER_ID","origin":"https://registration.lodge104.net"}'
```

## Step 5. Samsung Wallet

1. Create a Samsung account and register as a Samsung Wallet partner:
   <https://partner.walletsamsung.com>
2. Read the Samsung Wallet developer docs for the mobile ID verifier program
   and confirm it covers the United States:
   <https://developer.samsung.com/wallet>
3. Register the domain `registration.lodge104.net` and submit
   `samsung-reader.csr` (or the certificate details they require).
4. Download the issued certificate as PEM and note your partner ID.
5. Store the values:

```sh
P=lodge104/registration/wallet-id/samsung
aws secretsmanager put-secret-value --secret-id $P/reader-certificate --secret-string file://samsung-reader.pem
aws secretsmanager put-secret-value --secret-id $P/reader-private-key --secret-string file://samsung-reader.key
aws secretsmanager put-secret-value --secret-id $P/verifier-config --secret-string \
  '{"partnerId":"YOUR_PARTNER_ID","origin":"https://registration.lodge104.net"}'
```

## Step 6. Issuer trust roots (all wallets)

The trusted issuer (IACA) roots come from AAMVA's signed VICAL list:
<https://vical.dts.aamva.org/trustcertificates> (the three certificates there only
verify the list; the issuers' roots are inside the VICAL itself, from
<https://vical.dts.aamva.org/currentVical>). By downloading the VICAL you accept
AAMVA's relying-party terms:
<https://www.aamva.org/identity/mobile-driver-license-digital-trust-service/relying-parties/terms-and-conditions-for-relying-parties>

**This is automatic.** The `wallet-trust-refresher` function runs daily
(12:00 UTC), checks the VICAL against the AAMVA root pinned in
`amplify/functions/wallet-trust/aamva-root.ts`, and rewrites the
`trust/iaca-roots` secret when the list changes. It never writes a list that is
unsigned, stale (over 7 days), empty, or less than half the size of the current
one, and only branch deployments write (sandboxes dry-run). Check its logs in
CloudWatch (`wallet trust refresh {"outcome":...}`), and alarm on errors.

To seed the secret by hand before the first scheduled run, invoke the function
once, or store a bundle yourself:

```sh
aws secretsmanager put-secret-value \
  --secret-id lodge104/registration/wallet-id/trust/iaca-roots \
  --secret-string file://iaca-roots.pem
```

To roll back a bad update, Secrets Manager keeps the previous value as
`AWSPREVIOUS`; move the `AWSCURRENT` label back with
`aws secretsmanager update-secret-version-stage`.

## Step 7. Clean up

Delete the local copies once everything is stored:

```sh
shred -u ~/wallet-keys/*.key && rm -rf ~/wallet-keys
```

## Step 8. Turn it on (one flag per wallet)

The backend already reads these secrets (`amplify/backend.ts` grants read access to
`apple/reader-certificate`, `apple/reader-private-key`, `trust/iaca-roots` and
`request-state-key`). Nothing else needs wiring.

Defaults: **Apple on, Google and Samsung off.** To change one, set it to `true` or
`false` in the Amplify console (Hosting → Environment variables) and redeploy:

- `WALLET_APPLE_ENABLED`
- `WALLET_GOOGLE_ENABLED`
- `WALLET_SAMSUNG_ENABLED`

Before Apple works end to end:

1. `trust/iaca-roots` must hold real issuer roots (Step 6). While it is still the
   `FILL_ME_IN` placeholder, every response is rejected (fail closed).
2. The request is bound to `https://registration.lodge104.net` (override with the
   `WALLET_ORIGIN` environment variable). A wallet response only decrypts on that
   exact origin, so it will not work on localhost or a preview URL.

## Reference

Terraform never overwrites a value once you have entered it (`ignore_changes`).
State lives in `lodge104-terraform-state` at
`registration.lodge104.net/wallet-id/terraform.tfstate`, locked with
`lodge104-terraform-locks`.
