SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

.PHONY: install docs-assets docs-lint docs-build docs-serve report-sample report-test report-docs-figures help

install: ## Install dependencies
	@uv sync --group docs --group reports
	@if [ -d .git ]; then \
	  git config --local commit.template .gitmessage; \
	fi

docs-assets: ## Copy scenario-tests and reports assets into docs/
	@mkdir -p docs/scenario-tests/asset docs/reports/asset
	@cp -r scenario-tests/asset/* docs/scenario-tests/asset/
	@cp -r reports/asset/* docs/reports/asset/

docs-lint: ## Lint all markdown files
	@uv run pymarkdown scan -r docs README.md

docs-build: docs-assets ## Build documentation
	@uv run mkdocs build

docs-serve: docs-assets ## Serve documentation locally
	@uv run mkdocs serve

REPORT_CONFIG ?= reports/examples/environments.example.yaml
REPORT_SAMPLE_DIR ?= reports/out/sample
REPORTS := uv run --group reports reports

report-sample: ## Generate sample data, then write the summary and figures to reports/out/sample
	@$(REPORTS) generate-sample --config $(REPORT_CONFIG) \
	  -o $(REPORT_SAMPLE_DIR)/results.csv --events $(REPORT_SAMPLE_DIR)/events.json
	@$(REPORTS) summarize $(REPORT_SAMPLE_DIR)/results.csv --config $(REPORT_CONFIG) \
	  --out-dir $(REPORT_SAMPLE_DIR)

report-test: ## Run the reports unit tests
	@uv run --group reports pytest

report-docs-figures: report-sample ## Regenerate the sample figures shown in the docs
	@$(REPORTS) summarize $(REPORT_SAMPLE_DIR)/results.csv --config $(REPORT_CONFIG) \
	  --out-dir reports/out/docs --formats svg
	@cp reports/out/docs/daily-success-heatmap.svg reports/out/docs/failure-causes.svg reports/asset/
	@cp reports/out/docs/summary.json reports/examples/sample-summary.json
	@cp $(REPORT_SAMPLE_DIR)/events.json reports/examples/sample-events.json

help: ## Show help message
	@echo "Usage: make [target]"
	@echo ""
	@echo "Available targets:"
	@echo ""
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'
