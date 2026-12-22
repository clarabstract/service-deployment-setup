# The service's Neon project: one database, one endpoint that scales to
# zero, and the role that owns the tables. This provider keeps no password
# in the state. Nothing here ever deletes or replaces the project.

terraform {
  required_version = ">= 1.11.0"
  backend "local" {}
  required_providers {
    neon = {
      source = "neondatabase/neon"
      # A beta, which OpenTofu installs only when it is named exactly.
      version = "0.19.0-beta.5"
    }
  }
}

provider "neon" {}

variable "name" { type = string }

variable "organization" { type = string }

variable "region" { type = string }

variable "database" { type = string }

variable "owner_role" { type = string }

resource "neon_project" "service" {
  name                      = var.name
  org_id                    = var.organization
  region_id                 = var.region
  pg_version                = 18
  history_retention_seconds = 21600
  store_password            = true
  database_name             = var.database
  database_user             = var.owner_role

  branch = {
    name = "main"
  }

  primary_compute = {
    autoscaling_limit_min_cu = 0.25
    autoscaling_limit_max_cu = 0.25
    suspend_timeout_seconds  = 0
  }

  lifecycle {
    prevent_destroy = true
    # An existing project stays where it is, and as it was made.
    ignore_changes = [region_id, pg_version, org_id, database_name, database_user, branch]
  }
}

output "project_id" {
  value = neon_project.service.id
}
