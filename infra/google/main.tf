# What the service needs in Google Cloud before its database exists: the
# APIs, its own account, the places for its credentials and the log
# exclusion. The credentials themselves are never in this state: the setup
# writes them to Secret Manager directly, because after an import the
# provider would read a secret's text back into the state.

terraform {
  required_version = ">= 1.11.0"
  backend "local" {}
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "8.12.0"
    }
  }
}

provider "google" {
  project               = var.project
  billing_project       = var.project
  user_project_override = true
}

variable "project" { type = string }

variable "name" { type = string }

variable "account_id" { type = string }

variable "database_secret" {
  description = "The name of the secret that holds the login's address."
  type        = string
}

variable "log_exclusion" { type = string }

variable "apis" { type = set(string) }

resource "google_project_service" "needed" {
  for_each = var.apis

  service            = each.value
  disable_on_destroy = false
}

resource "google_service_account" "service" {
  depends_on = [google_project_service.needed]

  account_id   = var.account_id
  display_name = var.name
}

resource "google_secret_manager_secret" "service" {
  # By the key an earlier version gave it, so that its state still fits.
  for_each   = { direct_database_url = var.database_secret }
  depends_on = [google_project_service.needed]

  secret_id = each.value
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "service" {
  for_each = toset(["direct_database_url"])

  secret_id = google_secret_manager_secret.service[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.service.member
}

resource "google_logging_project_exclusion" "requests" {
  depends_on = [google_project_service.needed]

  name        = var.log_exclusion
  description = "Cloud Run's request logs aren't stored, so that a flood of requests can't use up the free log allowance"
  filter      = "resource.type=\"cloud_run_revision\" AND logName=\"projects/${var.project}/logs/run.googleapis.com%2Frequests\""
}

output "service_account_email" {
  value = google_service_account.service.email
}
