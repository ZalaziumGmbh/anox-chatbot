.DEFAULT_GOAL := help
.PHONY: help
help:
	@printf "make prd: release the successful build of GitHub main\n"

INFRA ?= $(if $(COMMANDER_HOME),$(COMMANDER_HOME)/workspaces/zalazium/infrastructure,../infrastructure)
.PHONY: prd
prd:
	@if command -v commander-make >/dev/null 2>&1; then commander-make prd; \
	else python3 "$(INFRA)/scripts/production.py" anox-chatbot; fi
