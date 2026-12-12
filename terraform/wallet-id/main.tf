/*
 * Secrets Manager entries for wallet mobile-ID (mDL) verification on the start
 * page (issue #2): Apple Wallet, Google Wallet and Samsung Wallet all use the
 * W3C Digital Credentials API with the `org-iso-mdoc` protocol, but each wallet
 * vendor has its own verifier onboarding and trusts its own reader certificate.
 *
 * Terraform creates the (empty) secrets; the lodge fills in the values by hand
 * (see README.md), so no private key passes through code or Terraform state.
 * `ignore_changes` keeps later applies from overwriting what was filled in.
 */

terraform {
  required_version = ">= 1.5"

  backend "s3" {
    bucket         = "lodge104-terraform-state"
    key            = "registration.lodge104.net/wallet-id/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "lodge104-terraform-locks"
    encrypt        = true
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

provider "aws" {
  region = var.region
}

variable "region" {
  description = "AWS region of the registration site's backend."
  type        = string
  default     = "us-east-1"
}

variable "name_prefix" {
  description = "Prefix for every secret name."
  type        = string
  default     = "lodge104/registration/wallet-id"
}

locals {
  # name => { description, template }. Templates only explain what to store.
  secrets = {
    # --- Apple: "Verify with Wallet on the Web" -----------------------------
    "apple/merchant-config" = {
      description = "Apple verifier identifiers. JSON: {\"merchantId\":\"...\",\"teamIdentifier\":\"ABCDE12345\",\"origin\":\"https://registration.lodge104.net\"}"
      template    = jsonencode({ merchantId = "FILL_ME_IN", teamIdentifier = "FILL_ME_IN", origin = "https://registration.lodge104.net" })
    }
    "apple/reader-certificate" = {
      description = "Apple-issued reader (ReaderAuth) certificate, PEM text."
      template    = "FILL_ME_IN"
    }
    "apple/reader-private-key" = {
      description = "Private key (EC P-256) that matches the Apple reader certificate, PEM text, unencrypted."
      template    = "FILL_ME_IN"
    }

    # --- Google: Wallet / Credential Manager (Chrome on Android) ------------
    "google/verifier-config" = {
      description = "Google verifier identifiers. JSON: {\"verifierId\":\"...\",\"origin\":\"https://registration.lodge104.net\"}"
      template    = jsonencode({ verifierId = "FILL_ME_IN", origin = "https://registration.lodge104.net" })
    }
    "google/reader-certificate" = {
      description = "Reader (ReaderAuth) certificate registered with Google, PEM text. Chain included if there is one."
      template    = "FILL_ME_IN"
    }
    "google/reader-private-key" = {
      description = "Private key (EC P-256) that matches the Google-registered reader certificate, PEM text, unencrypted."
      template    = "FILL_ME_IN"
    }

    # --- Samsung Wallet ------------------------------------------------------
    "samsung/verifier-config" = {
      description = "Samsung verifier identifiers. JSON: {\"partnerId\":\"...\",\"origin\":\"https://registration.lodge104.net\"}"
      template    = jsonencode({ partnerId = "FILL_ME_IN", origin = "https://registration.lodge104.net" })
    }
    "samsung/reader-certificate" = {
      description = "Reader (ReaderAuth) certificate registered with Samsung, PEM text."
      template    = "FILL_ME_IN"
    }
    "samsung/reader-private-key" = {
      description = "Private key (EC P-256) that matches the Samsung-registered reader certificate, PEM text, unencrypted."
      template    = "FILL_ME_IN"
    }

    # --- Shared trust store --------------------------------------------------
    "trust/iaca-roots" = {
      description = "Trusted mDL issuer (IACA) root certificates, concatenated PEM. Source: AAMVA Digital Trust Service list."
      template    = "FILL_ME_IN"
    }
  }
}

resource "aws_secretsmanager_secret" "wallet_id" {
  for_each = local.secrets

  name                    = "${var.name_prefix}/${each.key}"
  description             = each.value.description
  recovery_window_in_days = 7

  tags = {
    app     = "registration.lodge104.net"
    purpose = "wallet-mobile-id"
  }
}

resource "aws_secretsmanager_secret_version" "wallet_id_placeholder" {
  for_each = local.secrets

  secret_id     = aws_secretsmanager_secret.wallet_id[each.key].id
  secret_string = each.value.template

  lifecycle {
    ignore_changes = [secret_string]
  }
}

# ---------------------------------------------------------------------------
# Generated here (nothing to fill in): the HMAC key that binds each wallet
# request's nonce and ephemeral key to a session without server state.
# ---------------------------------------------------------------------------
resource "random_password" "request_state_key" {
  length  = 64
  special = false
}

resource "aws_secretsmanager_secret" "request_state_key" {
  name                    = "${var.name_prefix}/request-state-key"
  description             = "HMAC key for wallet request nonces (generated, do not edit)."
  recovery_window_in_days = 7

  tags = {
    app     = "registration.lodge104.net"
    purpose = "wallet-mobile-id"
  }
}

resource "aws_secretsmanager_secret_version" "request_state_key" {
  secret_id     = aws_secretsmanager_secret.request_state_key.id
  secret_string = random_password.request_state_key.result
}

output "secret_arns" {
  description = "ARNs to grant the registration-api Lambda read access to."
  value = merge(
    { for k, s in aws_secretsmanager_secret.wallet_id : k => s.arn },
    { "request-state-key" = aws_secretsmanager_secret.request_state_key.arn },
  )
}

output "fill_in_these" {
  description = "Secrets that need a value entered by hand."
  value       = [for k, s in aws_secretsmanager_secret.wallet_id : s.name]
}
