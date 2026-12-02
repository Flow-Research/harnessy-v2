#!/usr/bin/env bash
# Runs a command up to CI_RETRY_ATTEMPTS times (default 3) and waits
# CI_RETRY_DELAY_SECONDS (default 10) between attempts. Use it only for commands
# that are safe to repeat, such as lockfile-bound dependency installs that can
# fail on a registry or network error. When the last attempt fails, this script
# exits with the exit code of that attempt, so a real failure still fails the step.
#
# Usage: bash scripts/ci-retry.sh <command> [arguments...]
set -u

attempts="${CI_RETRY_ATTEMPTS:-3}"
delay="${CI_RETRY_DELAY_SECONDS:-10}"

if [ "$#" -eq 0 ]; then
	echo "ci-retry: no command given" >&2
	exit 2
fi
case "$attempts" in
	"" | *[!0-9]* | 0)
		echo "ci-retry: CI_RETRY_ATTEMPTS must be a positive integer" >&2
		exit 2
		;;
esac
case "$delay" in
	"" | *[!0-9]*)
		echo "ci-retry: CI_RETRY_DELAY_SECONDS must be a non-negative integer" >&2
		exit 2
		;;
esac

attempt=1
while true; do
	"$@"
	status=$?
	if [ "$status" -eq 0 ]; then
		exit 0
	fi
	if [ "$attempt" -ge "$attempts" ]; then
		echo "ci-retry: attempt $attempt of $attempts failed with exit code $status: $*" >&2
		exit "$status"
	fi
	echo "ci-retry: attempt $attempt of $attempts failed with exit code $status; retrying in ${delay}s: $*" >&2
	sleep "$delay"
	attempt=$((attempt + 1))
done
