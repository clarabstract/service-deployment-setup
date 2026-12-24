# The service's API, apps, grants and membership stub in Auth0. The setup
# reads all of it back after every run. No secret is in the state: the
# script's secret and the Actions' secrets go through write-only arguments.
# Google sign-in, and which apps are on it, isn't here: Auth0 may give back the
# Google client's secret with it, so the setup sees to it with calls of its own.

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

variable "audience" { type = string }

variable "audiences" {
  description = "The audience, and with --new-api the ones before it, until every check has passed."
  type        = set(string)
}

variable "scopes" { type = object({ read = string, write = string }) }

variable "script_scopes" { type = list(string) }

variable "skip_consent" { type = bool }

variable "callbacks" { type = list(string) }

variable "admin_ui" {
  description = "Whether the admin page's app is there."
  type        = bool
}

variable "admin_page" {
  description = "The one address the admin page's app may return to."
  type        = string
}

variable "admin_told" {
  description = "Whether the stub is told that app and the roles. Only once the app has been read back."
  type        = bool
}

variable "roles" {
  description = "Every role the service declares, with a space between them."
  type        = string
}

variable "household_id" { type = string }

variable "namespace" { type = string }

variable "owner_auth0_user_id" { type = string }

variable "owner_user_id" { type = string }

variable "script_user_id" { type = string }

variable "stub_code" { type = string }

variable "stub_runtime" { type = string }

variable "script_secret_version" { type = number }

variable "script_secret" {
  description = "Only sent when script_secret_version changes."
  type        = string
  ephemeral   = true
}

# None of the stub's values is secret, so a change of one shows as another
# version, which is what makes the provider send them again.
locals {
  # Another service's run knows an app of the setup's by this.
  mark = { service-deployment-setup = var.name }

  admin_secrets = var.admin_ui && var.admin_told ? { ADMIN_UI_CLIENT_ID = auth0_client.admin[0].id, SERVICE_ROLES = var.roles } : {}

  stub_secrets_version = 1 + parseint(substr(sha256(jsonencode([
    var.namespace, var.audience, var.household_id, var.owner_auth0_user_id, var.owner_user_id, var.script_user_id,
    auth0_client.script.id, local.admin_secrets,
  ])), 0, 7), 16)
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
      policy = "require_client_grant"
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
}

resource "auth0_client" "owner" {
  depends_on = [terraform_data.identity]

  name                = "${var.name}-owner"
  description         = "The owner's sign-in for ${var.name}"
  client_metadata     = local.mark
  app_type            = "native"
  is_first_party      = true
  oidc_conformant     = true
  grant_types         = ["authorization_code", "refresh_token"]
  callbacks           = var.callbacks
  allowed_logout_urls = []
  allowed_origins     = []
  web_origins         = []
  cross_origin_auth   = false

  jwt_configuration {
    alg = "RS256"
  }

  # The provider wants the idle lifetime to be the shorter one.
  refresh_token {
    rotation_type                = "rotating"
    expiration_type              = "expiring"
    leeway                       = 10
    idle_token_lifetime          = 31557599
    infinite_idle_token_lifetime = false
    token_lifetime               = 31557600
    infinite_token_lifetime      = false
  }
}

resource "auth0_client_credentials" "owner" {
  client_id             = auth0_client.owner.id
  authentication_method = "none"
}

# The admin page's app. With no refresh token, the page signs in again to
# renew its token.
resource "auth0_client" "admin" {
  count      = var.admin_ui ? 1 : 0
  depends_on = [terraform_data.identity]

  name                = "${var.name}-admin"
  description         = "The admin page's sign-in for ${var.name}"
  client_metadata     = local.mark
  app_type            = "spa"
  is_first_party      = true
  oidc_conformant     = true
  grant_types         = ["authorization_code"]
  callbacks           = [var.admin_page]
  allowed_logout_urls = [var.admin_page]
  allowed_origins     = []
  web_origins         = []
  cross_origin_auth   = false

  jwt_configuration {
    alg = "RS256"
  }
}

resource "auth0_client_credentials" "admin" {
  count = var.admin_ui ? 1 : 0

  client_id             = auth0_client.admin[0].id
  authentication_method = "none"
}

resource "auth0_client" "script" {
  depends_on = [terraform_data.identity]

  name              = "${var.name}-script"
  description       = "The script's credential for ${var.name}"
  client_metadata   = local.mark
  app_type          = "non_interactive"
  is_first_party    = true
  oidc_conformant   = true
  grant_types       = ["client_credentials"]
  callbacks         = []
  allowed_origins   = []
  web_origins       = []
  cross_origin_auth = false

  jwt_configuration {
    alg = "RS256"
  }
}

resource "auth0_client_credentials" "script" {
  client_id                = auth0_client.script.id
  authentication_method    = "client_secret_post"
  client_secret_wo         = var.script_secret
  client_secret_wo_version = var.script_secret_version
}

resource "auth0_client_grant" "owner" {
  for_each = auth0_resource_server_scopes.service

  client_id    = auth0_client.owner.id
  audience     = each.value.resource_server_identifier
  subject_type = "user"
  scopes       = [var.scopes.read, var.scopes.write]
}

resource "auth0_client_grant" "admin" {
  for_each = { for audience, scopes in auth0_resource_server_scopes.service : audience => scopes if var.admin_ui }

  client_id    = auth0_client.admin[0].id
  audience     = each.value.resource_server_identifier
  subject_type = "user"
  scopes       = [var.scopes.read, var.scopes.write]
}

resource "auth0_client_grant" "script" {
  for_each = auth0_resource_server_scopes.service

  client_id    = auth0_client.script.id
  audience     = each.value.resource_server_identifier
  subject_type = "client"
  scopes       = var.script_scopes
}

resource "auth0_action" "post_login" {
  depends_on = [terraform_data.identity]

  name    = "${var.name}-post-login"
  runtime = var.stub_runtime
  code    = var.stub_code
  deploy  = true

  supported_triggers {
    id      = "post-login"
    version = "v3"
  }

  secrets_wo {
    name  = "CLAIM_NAMESPACE"
    value = var.namespace
  }
  secrets_wo {
    name  = "SERVICE_AUDIENCE"
    value = var.audience
  }
  secrets_wo {
    name  = "HOUSEHOLD_ID"
    value = var.household_id
  }
  secrets_wo {
    name  = "OWNER_AUTH0_USER_ID"
    value = var.owner_auth0_user_id
  }
  secrets_wo {
    name  = "OWNER_USER_ID"
    value = var.owner_user_id
  }
  dynamic "secrets_wo" {
    for_each = local.admin_secrets
    content {
      name  = secrets_wo.key
      value = secrets_wo.value
    }
  }
  secrets_wo_version = local.stub_secrets_version
}

resource "auth0_action" "credentials_exchange" {
  depends_on = [terraform_data.identity]

  name    = "${var.name}-credentials-exchange"
  runtime = var.stub_runtime
  code    = var.stub_code
  deploy  = true

  supported_triggers {
    id      = "credentials-exchange"
    version = "v2"
  }

  secrets_wo {
    name  = "CLAIM_NAMESPACE"
    value = var.namespace
  }
  secrets_wo {
    name  = "SERVICE_AUDIENCE"
    value = var.audience
  }
  secrets_wo {
    name  = "HOUSEHOLD_ID"
    value = var.household_id
  }
  secrets_wo {
    name  = "SCRIPT_CLIENT_ID"
    value = auth0_client.script.id
  }
  secrets_wo {
    name  = "SCRIPT_USER_ID"
    value = var.script_user_id
  }
  secrets_wo_version = local.stub_secrets_version
}

# Each adds one binding after those that are there, and touches no other.
resource "auth0_trigger_action" "post_login" {
  trigger   = "post-login"
  action_id = auth0_action.post_login.id
}

resource "auth0_trigger_action" "credentials_exchange" {
  trigger   = "credentials-exchange"
  action_id = auth0_action.credentials_exchange.id
}

output "owner_client_id" {
  value = auth0_client.owner.id
}

output "admin_client_id" {
  value = one(auth0_client.admin[*].id)
}

output "script_client_id" {
  value = auth0_client.script.id
}
