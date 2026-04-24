# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Query dependency usage numbers from the CSV, filtered by a search term."""

import csv
import sys
from collections import defaultdict


def main():
    if len(sys.argv) < 3:
        print("Usage: query.py <csv_path> <search_term>", file=sys.stderr)
        sys.exit(1)

    csv_path = sys.argv[1]
    search_term = sys.argv[2].lower()

    # Collect data: {library: {sdk: count}}
    data: dict[str, dict[str, int]] = defaultdict(dict)
    all_sdks: set[str] = set()

    with open(csv_path, newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            lib = row["libraries"]
            lib_fixed = row["libraries_fixed"]
            if search_term in lib.lower() or search_term in lib_fixed.lower():
                sdk = row["event_aggregates_sdk_name"]
                count = int(row["error_aggregates_total_organizations"])
                data[lib][sdk] = count
                all_sdks.add(sdk)

    if not data:
        print(f"No libraries found matching '{search_term}'.")
        sys.exit(0)

    # Sort SDKs and libraries
    sdks = sorted(all_sdks)
    # Sort libraries by total count descending
    libs_with_totals = []
    for lib, sdk_counts in data.items():
        total = sum(sdk_counts.values())
        libs_with_totals.append((lib, total, sdk_counts))
    libs_with_totals.sort(key=lambda x: -x[1])

    # Build markdown table
    header = ["Library"] + sdks + ["Total"]
    sep = ["-" * max(len(h), 3) for h in header]
    # Right-align number columns
    sep = [sep[0]] + [s + ":" for s in sep[1:]]

    print("| " + " | ".join(header) + " |")
    print("| " + " | ".join(sep) + " |")

    for lib, total, sdk_counts in libs_with_totals:
        cells = [lib]
        for sdk in sdks:
            cells.append(str(sdk_counts.get(sdk, "")))
        cells.append(str(total))
        print("| " + " | ".join(cells) + " |")

    print(f"\n**{len(libs_with_totals)} libraries** matching '{search_term}' across **{len(sdks)} SDKs**.")


if __name__ == "__main__":
    main()
