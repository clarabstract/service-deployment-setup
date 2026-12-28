# The service's own API in Auth0, with its scopes. The apps, the membership
# Action and the connections aren't here: every service in the tenant shares
# them, so no state may own one, and the setup sees to its own part of each,
# and to the grants, with calls of its own.

terraform {
  required_version = ">= 1.11.0"
  backend "local" {}
  required_providers {
    auth0 = {
      source  = "auth0/auth0"
      version = "1.66.0"
    }
  }
}

provider "auth0" {}

variable "identity" {
  description = "What can't change after the first run."
  type        = map(string)
}

variable "name" { type = string }

variable "audiences" {
  description = "The audience, and with --new-api the ones before it, until every check has passed."
  type        = set(string)
}

variable "scopes" { type = object({ read = string, write = string, admin = string }) }

variable "skip_consent" { type = bool }

variable "client_access" {
  description = "Whether an app may get a token for itself: with a grant, or never on the membership service's API."
  type        = string
}

resource "terraform_data" "identity" {
  input = var.identity
}

resource "auth0_resource_server" "service" {
  for_each   = var.audiences
  depends_on = [terraform_data.identity]

  identifier                                      = each.value
  name                                            = var.name
  signing_alg                                     = "RS256"
  token_dialect                                   = "rfc9068_profile"
  enforce_policies                                = false
  token_lifetime                                  = 3600
  token_lifetime_for_web                          = 3600
  allow_offline_access                            = true
  skip_consent_for_verifiable_first_party_clients = var.skip_consent

  subject_type_authorization {
    user {
      policy = "require_client_grant"
    }
    client {
      policy = var.client_access
    }
  }
}

resource "auth0_resource_server_scopes" "service" {
  for_each = auth0_resource_server.service

  resource_server_identifier = each.value.identifier

  scopes {
    name        = var.scopes.read
    description = "Read"
  }
  scopes {
    name        = var.scopes.write
    description = "Read and change"
  }
  scopes {
    name        = var.scopes.admin
    description = "Use every role the person has"
  }
}
