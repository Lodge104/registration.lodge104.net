# Wallet credentials (Terraform)

Creates the Secrets Manager entries the Apple Wallet and Google Wallet
membership cards need. Terraform only creates the empty secrets; you fill in
the values yourself, so credentials never live in code or Terraform state
(the one exception is `apple/auth-token-key`, which is randomly generated).

```sh
cd terraform/wallet
terraform init
terraform plan
terraform apply
```

Then enter each value (replace the id with the name from `fill_in_these`):

```sh
aws secretsmanager put-secret-value \
  --secret-id lodge104/registration/wallet/apple/pass-certificate \
  --secret-string file://pass-certificate.pem
```

| Secret | What to store | Where it comes from |
| --- | --- | --- |
| `apple/pass-config` | JSON `{"passTypeIdentifier":"pass.…","teamIdentifier":"…"}` | Apple Developer → Identifiers (Pass Type IDs); Team ID under Membership |
| `apple/pass-certificate` | Pass Type ID certificate, PEM | Create the certificate for the Pass Type ID, export as PEM |
| `apple/pass-private-key` | Its private key, PEM, unencrypted | The key made with the certificate signing request |
| `apple/wwdr-certificate` | Apple WWDR intermediate (G4), PEM | developer.apple.com/certificationauthority |
| `google/wallet-config` | JSON `{"issuerId":"…","classSuffix":"…"}` | Google Pay & Wallet Console → issuer ID |
| `google/service-account` | Full service-account JSON key | Google Cloud → service account with the Wallet API enabled; add it as a user in the Wallet Console |

Terraform never overwrites a value once you have entered it (`ignore_changes`).

State: this directory uses local state by default. Point it at the lodge's
existing remote backend (the `lodge104-terraform-locks` table) if you want it
shared.
