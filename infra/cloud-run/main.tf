# The Cloud Run service in one region, and its domain mapping if it has
# one. Each region has a state of its own, so that with --new-api the
# service in the old region stays until every check has passed.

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

variable "region" { type = string }

variable "name" { type = string }

variable "image" { type = string }

variable "service_account" { type = string }

variable "ingress" {
  description = "As the service has it now. The setup opens and closes the service itself, after its checks."
  type        = string
}

variable "settings" {
  description = "The plain settings, by environment variable."
  type        = map(string)
}

variable "secret_settings" {
  description = "The settings read from Secret Manager, by environment variable, each at one fixed version."
  type        = map(object({ secret = string, version = string }))
}

variable "revision_marker" {
  description = "Changes when the database changed, so that a new revision starts and checks it."
  type        = string
}

variable "custom_domain" {
  type    = string
  default = null
}

variable "take_domain_over" {
  description = "Set while the domain is still mapped to the service in another region."
  type        = bool
}

resource "google_cloud_run_v2_service" "service" {
  name                 = var.name
  location             = var.region
  ingress              = var.ingress
  invoker_iam_disabled = true
  deletion_protection  = false

  scaling {
    min_instance_count = 0
  }

  template {
    service_account                  = var.service_account
    timeout                          = "60s"
    max_instance_request_concurrency = 80
    labels = {
      service-deployment-setup = var.revision_marker
    }

    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      image = var.image

      resources {
        cpu_idle          = true
        startup_cpu_boost = false
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      dynamic "env" {
        for_each = var.settings
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = var.secret_settings
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value.secret
              version = env.value.version
            }
          }
        }
      }
    }
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }
}

resource "google_cloud_run_domain_mapping" "service" {
  count = var.custom_domain == null ? 0 : 1

  name     = var.custom_domain
  location = var.region

  metadata {
    namespace = var.project
  }

  spec {
    route_name     = google_cloud_run_v2_service.service.name
    force_override = var.take_domain_over
  }

  lifecycle {
    # Only matters while the mapping is made, and a change would make it again.
    ignore_changes = [spec[0].force_override]
  }
}
