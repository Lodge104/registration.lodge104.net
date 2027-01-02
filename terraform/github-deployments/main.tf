/*
 * IAM role for .github/workflows/amplify-deployments.yml, which reports Amplify
 * Hosting builds to GitHub. It can only list this app's build jobs, and only
 * this repository's "production" and "beta" environments can assume it.
 */

terraform {
  required_version = ">= 1.5"

  backend "s3" {
    bucket         = "lodge104-terraform-state"
    key            = "registration.lodge104.net/github-deployments/terraform.tfstate"
    region         = "us-east-1"
    dynamodb_table = "lodge104-terraform-locks"
    encrypt        = true
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "us-east-1"
}

locals {
  # GitHub's immutable subject format (owner and repository IDs included).
  repo_subject = "repo:Lodge104@16073094/registration.lodge104.net@1468925949"
  app_id       = "d1c2x4zpjcxv7w"
  branches     = ["main", "release/v2.0.0"]
}

data "aws_caller_identity" "current" {}

# Account-wide provider, managed outside this project.
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [for e in ["production", "beta"] : "${local.repo_subject}:environment:${e}"]
    }
  }
}

data "aws_iam_policy_document" "list_jobs" {
  statement {
    actions = ["amplify:ListJobs"]
    resources = [
      for b in local.branches :
      "arn:aws:amplify:us-east-1:${data.aws_caller_identity.current.account_id}:apps/${local.app_id}/branches/${b}/jobs/*"
    ]
  }
}

resource "aws_iam_role" "status" {
  name               = "registration-github-amplify-status"
  description        = "Lets GitHub Actions read Amplify build status for registration.lodge104.net"
  assume_role_policy = data.aws_iam_policy_document.trust.json

  tags = {
    app = "registration.lodge104.net"
  }
}

resource "aws_iam_role_policy" "list_jobs" {
  name   = "list-amplify-jobs"
  role   = aws_iam_role.status.id
  policy = data.aws_iam_policy_document.list_jobs.json
}
