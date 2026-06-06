#!/usr/bin/env python3
import argparse
import json
import os
import re
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

DEFAULT_BASE_URL = "https://sentry.io"
DEFAULT_ORG = "your-org"
DEFAULT_PROJECT = "your-project"
DEFAULT_ENVIRONMENT = "production"
MAX_LIMIT = 50

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
IP_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")


def redact_string(value):
    value = EMAIL_RE.sub("[REDACTED_EMAIL]", value)
    value = IP_RE.sub("[REDACTED_IP]", value)
    return value


def redact_data(value):
    if isinstance(value, str):
        return redact_string(value)
    if isinstance(value, list):
        return [redact_data(item) for item in value]
    if isinstance(value, dict):
        redacted = {}
        for key, item in value.items():
            if key.lower() in {"email", "ip", "ip_address"}:
                redacted[key] = "[REDACTED]"
            else:
                redacted[key] = redact_data(item)
        return redacted
    return value


def next_cursor(link_header):
    if not link_header:
        return None
    for part in link_header.split(","):
        if 'rel="next"' in part and 'results="true"' in part:
            match = re.search(r'cursor="([^"]+)"', part)
            if match:
                return match.group(1)
    return None


def request_json(url, token, retries=1):
    req = Request(url)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Accept", "application/json")

    attempt = 0
    while True:
        try:
            with urlopen(req) as resp:
                body = resp.read().decode("utf-8")
                data = json.loads(body) if body else None
                return data, resp.headers
        except HTTPError as err:
            body = err.read().decode("utf-8", "ignore")
            if attempt < retries and (err.code >= 500 or err.code == 429):
                attempt += 1
                time.sleep(1)
                continue
            raise RuntimeError(f"HTTP {err.code} for {url}: {body or 'request failed'}") from err
        except URLError as err:
            if attempt < retries:
                attempt += 1
                time.sleep(1)
                continue
            raise RuntimeError(f"Network error for {url}: {err.reason}") from err


def read_sentryclirc_token():
    config_path = Path.home() / ".sentryclirc"
    try:
        config = config_path.read_text(encoding="utf-8")
    except OSError:
        return ""

    match = re.search(r"^\s*token\s*=\s*(\S+)\s*$", config, flags=re.MULTILINE)
    return match.group(1) if match else ""


def build_url(base_url, path, params=None):
    base = base_url.rstrip("/")
    url = f"{base}{path}"
    if params:
        url = f"{url}?{urlencode(params, doseq=True)}"
    return url


def paged_get(base_url, path, params, token, limit):
    results = []
    cursor = None
    while len(results) < limit:
        page_params = dict(params)
        page_params["per_page"] = min(MAX_LIMIT, limit - len(results))
        if cursor:
            page_params["cursor"] = cursor
        url = build_url(base_url, path, page_params)
        data, headers = request_json(url, token)
        if not data:
            break
        results.extend(data)
        cursor = next_cursor(headers.get("Link"))
        if not cursor:
            break
    return results[:limit]


def require_org_project(org, project):
    if org == DEFAULT_ORG or project == DEFAULT_PROJECT:
        raise RuntimeError(
            "Missing org/project. Set SENTRY_ORG and SENTRY_PROJECT or pass --org/--project."
        )


def require_org(org):
    if org == DEFAULT_ORG:
        raise RuntimeError("Missing org. Set SENTRY_ORG or pass --org.")


def handle_list_issues(args, token, base_url):
    require_org_project(args.org, args.project)
    limit = min(args.limit, MAX_LIMIT)
    params = {
        "statsPeriod": args.time_range,
        "environment": args.environment,
    }
    if args.query:
        params["query"] = args.query

    path = f"/api/0/projects/{args.org}/{args.project}/issues/"
    issues = paged_get(base_url, path, params, token, limit)
    return issues


def handle_list_projects(args, token, base_url):
    require_org(args.org)
    path = f"/api/0/organizations/{args.org}/projects/"
    projects = paged_get(base_url, path, {}, token, MAX_LIMIT)
    return [
        {
            "slug": project.get("slug"),
            "name": project.get("name"),
            "platform": project.get("platform"),
        }
        for project in projects
    ]


def handle_issue_detail(args, token, base_url):
    require_org(args.org)
    path = f"/api/0/organizations/{args.org}/issues/{args.issue_id}/"
    url = build_url(base_url, path)
    data, _ = request_json(url, token)
    return data


def handle_issue_events(args, token, base_url):
    require_org(args.org)
    limit = min(args.limit, MAX_LIMIT)
    params = {
        "statsPeriod": args.time_range,
        "environment": args.environment,
    }
    if args.query:
        params["query"] = args.query

    path = f"/api/0/organizations/{args.org}/issues/{args.issue_id}/events/"
    events = paged_get(base_url, path, params, token, limit)
    return events


def handle_event_detail(args, token, base_url):
    require_org_project(args.org, args.project)
    path = f"/api/0/projects/{args.org}/{args.project}/events/{args.event_id}/"
    url = build_url(base_url, path)
    data, _ = request_json(url, token)
    if data and not args.include_entries:
        data = dict(data)
        data.pop("entries", None)
    return data


def issue_window_count(issue, time_range):
    stats = issue.get("stats", {}).get(time_range, [])
    return sum(bucket[1] for bucket in stats if isinstance(bucket, list) and len(bucket) > 1)


def compact_issue(issue, project, time_range):
    return {
        "project": project,
        "shortId": issue.get("shortId"),
        "id": issue.get("id"),
        "title": issue.get("title"),
        "culprit": issue.get("culprit"),
        "level": issue.get("level"),
        "status": issue.get("status"),
        "substatus": issue.get("substatus"),
        "priority": issue.get("priority"),
        "totalCount": int(issue.get("count") or 0),
        "windowCount": issue_window_count(issue, time_range),
        "userCount": issue.get("userCount"),
        "firstSeen": issue.get("firstSeen"),
        "lastSeen": issue.get("lastSeen"),
        "permalink": issue.get("permalink"),
        "metadataType": (issue.get("metadata") or {}).get("type"),
        "metadataValue": (issue.get("metadata") or {}).get("value"),
    }


def handle_production_summary(args, token, base_url):
    require_org(args.org)
    time_range = args.time_range
    environment = args.environment
    limit = min(args.limit, MAX_LIMIT)

    if args.projects:
        projects = [project.strip() for project in args.projects.split(",") if project.strip()]
    else:
        projects = [project["slug"] for project in handle_list_projects(args, token, base_url)]

    rows = []
    for project in projects:
        params = {
            "statsPeriod": time_range,
            "environment": environment,
            "query": args.query,
            "sort": "freq",
        }
        path = f"/api/0/projects/{args.org}/{project}/issues/"
        issues = paged_get(base_url, path, params, token, MAX_LIMIT)
        rows.extend(compact_issue(issue, project, time_range) for issue in issues)

    rows.sort(
        key=lambda row: (
            row["windowCount"],
            row["totalCount"],
            row["lastSeen"] or "",
        ),
        reverse=True,
    )
    active_rows = [row for row in rows if row["windowCount"] > 0]

    return {
        "org": args.org,
        "environment": environment,
        "timeRange": time_range,
        "projectsChecked": projects,
        "issueRows": len(rows),
        "activeIssuesInWindow": len(active_rows),
        "eventsInWindow": sum(row["windowCount"] for row in rows),
        "issues": active_rows[:limit],
    }


def build_parser():
    parser = argparse.ArgumentParser(
        description="Read-only Sentry API helper for issues and events"
    )
    parser.add_argument(
        "--base-url",
        default=os.environ.get("SENTRY_BASE_URL", DEFAULT_BASE_URL),
        help="Sentry base URL (default: https://sentry.io)",
    )
    parser.add_argument(
        "--org",
        default=os.environ.get("SENTRY_ORG", DEFAULT_ORG),
        help="Sentry org slug",
    )
    parser.add_argument(
        "--project",
        default=os.environ.get("SENTRY_PROJECT", DEFAULT_PROJECT),
        help="Sentry project slug",
    )
    parser.add_argument(
        "--no-redact",
        action="store_true",
        help="Do not redact PII in output",
    )

    subparsers = parser.add_subparsers(dest="command", required=True)

    list_projects = subparsers.add_parser("list-projects", help="List projects")

    list_issues = subparsers.add_parser("list-issues", help="List issues")
    list_issues.add_argument("--time-range", default="24h")
    list_issues.add_argument("--environment", default=DEFAULT_ENVIRONMENT)
    list_issues.add_argument("--query", default="")
    list_issues.add_argument("--limit", type=int, default=20)

    issue_detail = subparsers.add_parser("issue-detail", help="Issue detail")
    issue_detail.add_argument("issue_id")

    issue_events = subparsers.add_parser("issue-events", help="Issue events")
    issue_events.add_argument("issue_id")
    issue_events.add_argument("--time-range", default="24h")
    issue_events.add_argument("--environment", default=DEFAULT_ENVIRONMENT)
    issue_events.add_argument("--query", default="")
    issue_events.add_argument("--limit", type=int, default=20)

    event_detail = subparsers.add_parser("event-detail", help="Event detail")
    event_detail.add_argument("event_id")
    event_detail.add_argument(
        "--include-entries",
        action="store_true",
        help="Include event entries (may contain stack traces)",
    )

    production_summary = subparsers.add_parser(
        "production-summary",
        help="Summarize unresolved production issues across projects",
    )
    production_summary.add_argument("--time-range", default="24h", choices=["24h", "14d"])
    production_summary.add_argument("--environment", default=DEFAULT_ENVIRONMENT)
    production_summary.add_argument("--query", default="is:unresolved")
    production_summary.add_argument("--limit", type=int, default=20)
    production_summary.add_argument(
        "--projects",
        default="",
        help="Comma-separated project slugs. Defaults to every project in the org.",
    )

    return parser


def main():
    parser = build_parser()
    args = parser.parse_args()

    token = os.environ.get("SENTRY_AUTH_TOKEN") or read_sentryclirc_token()
    if not token:
        raise RuntimeError("Missing SENTRY_AUTH_TOKEN env var and no token found in ~/.sentryclirc.")

    base_url = args.base_url

    if args.command == "list-projects":
        data = handle_list_projects(args, token, base_url)
    elif args.command == "list-issues":
        data = handle_list_issues(args, token, base_url)
    elif args.command == "issue-detail":
        data = handle_issue_detail(args, token, base_url)
    elif args.command == "issue-events":
        data = handle_issue_events(args, token, base_url)
    elif args.command == "event-detail":
        data = handle_event_detail(args, token, base_url)
    elif args.command == "production-summary":
        data = handle_production_summary(args, token, base_url)
    else:
        raise RuntimeError(f"Unknown command: {args.command}")

    if not args.no_redact:
        data = redact_data(data)

    print(json.dumps(data, indent=2, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)
