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

variable "secrets" {
  description = "The names of the three secrets."
  type        = object({ database_url = string, direct_database_url = string, script_credential = string })
}

variable "log_exclusion" { type = string }

variable "apis" { type = set(string) }

variable "image_repository" { type = string }

variable "image_regions" {
  description = "The service's region, and old ones until the setup deletes what is there."
  type        = set(string)
}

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
  for_each   = { for key, name in var.secrets : key => name }
  depends_on = [google_project_service.needed]

  secret_id = each.value
  replication {
    auto {}
  }
}

# The two database addresses, and not the script's credential.
resource "google_secret_manager_secret_iam_member" "service" {
  for_each = toset(["database_url", "direct_database_url"])

  secret_id = google_secret_manager_secret.service[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.service.member
}

# The service's images. The setup uploads them and deletes old ones itself.
resource "google_artifact_registry_repository" "images" {
  for_each   = var.image_regions
  depends_on = [google_project_service.needed]

  location      = each.value
  repository_id = var.image_repository
  format        = "DOCKER"
  description   = "Images of ${var.name}, uploaded by service-deployment-setup"

  # Scanning costs money for every image.
  vulnerability_scanning_config {
    enablement_config = "DISABLED"
  }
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
