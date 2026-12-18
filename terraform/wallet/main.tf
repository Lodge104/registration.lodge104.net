/*
 * Secrets Manager entries for the Apple Wallet and Google Wallet membership
 * cards. Terraform creates the (empty) secrets; the lodge fills in the values
 * by hand in the AWS console or CLI, so no credential ever passes through code
 * or Terraform state:
 *
 *   aws secretsmanager put-secret-value --secret-id <name> --secret-string file://value.json
 *
 * `ignore_changes` on every secret version keeps later `terraform apply` runs
 * from overwriting what was filled in.
 */

terraform {
  required_version = ">= 1.5"

  # The lodge's shared state bucket (versioned, encrypted, public access
  # blocked) and lock table; one state file per project, keyed by project name.
  backend "s3" {
    bucket         = "lodge104-terraform-state"
    key            = "registration.lodge104.net/wallet/terraform.tfstate"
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
  default     = "lodge104/registration/wallet"
}

locals {
  # name => { description, template }. The template is only the placeholder
  # that explains what to store; it holds no real value.
  secrets = {
    "apple/pass-config" = {
      description = "Apple Wallet identifiers. JSON: {\"passTypeIdentifier\":\"pass.net.lodge104...\",\"teamIdentifier\":\"ABCDE12345\"}"
      template    = jsonencode({ passTypeIdentifier = "FILL_ME_IN", teamIdentifier = "FILL_ME_IN" })
    }
    "apple/pass-certificate" = {
      description = "Apple Pass Type ID signing certificate, PEM text (the .pem exported from the developer account)."
      template    = "FILL_ME_IN"
    }
    "apple/pass-private-key" = {
      description = "Private key for the Pass Type ID certificate, PEM text, unencrypted."
      template    = "FILL_ME_IN"
    }
    "apple/wwdr-certificate" = {
      description = "Apple Worldwide Developer Relations intermediate certificate, PEM text (the G4 one that matches the pass certificate)."
      template    = "FILL_ME_IN"
    }
    "google/wallet-config" = {
      description = "Google Wallet identifiers. JSON: {\"issuerId\":\"3388000000012345678\",\"classSuffix\":\"lodge104_membership\"}"
      template    = jsonencode({ issuerId = "FILL_ME_IN", classSuffix = "lodge104_membership" })
    }
    "google/service-account" = {
      description = "Google Wallet API service account key: the full JSON key file downloaded from Google Cloud."
      template    = "FILL_ME_IN"
    }
  }
}

resource "aws_secretsmanager_secret" "wallet" {
  for_each = local.secrets

  name                    = "${var.name_prefix}/${each.key}"
  description             = each.value.description
  recovery_window_in_days = 7

  tags = {
    app     = "registration.lodge104.net"
    purpose = "wallet-membership-card"
  }
}

resource "aws_secretsmanager_secret_version" "wallet_placeholder" {
  for_each = local.secrets

  secret_id     = aws_secretsmanager_secret.wallet[each.key].id
  secret_string = each.value.template

  lifecycle {
    # Never overwrite a value that has been filled in by hand.
    ignore_changes = [secret_string]
  }
}

# ---------------------------------------------------------------------------
# Generated here (nothing to fill in): the key that signs the per-pass tokens
# Apple Wallet devices send back when they ask for updates, so only the pass we
# issued can register for or fetch it.
# ---------------------------------------------------------------------------
resource "random_password" "apple_auth_key" {
  length  = 64
  special = false
}

resource "aws_secretsmanager_secret" "apple_auth_key" {
  name                    = "${var.name_prefix}/apple/auth-token-key"
  description             = "HMAC key for Apple Wallet per-pass authentication tokens (generated, do not edit)."
  recovery_window_in_days = 7

  tags = {
    app     = "registration.lodge104.net"
    purpose = "wallet-membership-card"
  }
}

resource "aws_secretsmanager_secret_version" "apple_auth_key" {
  secret_id     = aws_secretsmanager_secret.apple_auth_key.id
  secret_string = random_password.apple_auth_key.result
}

output "secret_arns" {
  description = "ARNs to grant the wallet Lambdas read access to."
  value = merge(
    { for k, s in aws_secretsmanager_secret.wallet : k => s.arn },
    { "apple/auth-token-key" = aws_secretsmanager_secret.apple_auth_key.arn },
  )
}

output "fill_in_these" {
  description = "Secrets that need a value entered by hand."
  value       = [for k, s in aws_secretsmanager_secret.wallet : s.name]
}
