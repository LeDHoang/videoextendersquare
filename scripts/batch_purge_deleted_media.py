"""What is still stored of deleted posts and closed accounts. A dry run unless --apply is given.

    .venv/bin/python scripts/batch_purge_deleted_media.py [--days 30]
    .venv/bin/python scripts/batch_purge_deleted_media.py --closed-accounts --apply

The first form reports what SX_DELETED_MEDIA_PURGE_DAYS=<days> would delete and
what stays as evidence. --closed-accounts --apply queues the stored files of
accounts closed before server/file_deletions.py existed. This script deletes no
file itself: the app deletes what is queued, on its next pass.
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))  # repo root

from server import file_deletions  # noqa: E402
from server.social import database  # noqa: E402


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--days", type=int, default=file_deletions.retention_days() or file_deletions.SUGGESTED_DAYS)
    parser.add_argument("--closed-accounts", action="store_true", help="look at accounts closed before the queue existed")
    parser.add_argument("--apply", action="store_true", help="queue the files of those closed accounts")
    args = parser.parse_args(argv)
    if args.apply and not args.closed_accounts:
        parser.error("--apply needs --closed-accounts; deleted posts go by SX_DELETED_MEDIA_PURGE_DAYS")

    with database.SessionLocal() as db:
        if args.closed_accounts:
            accounts = file_deletions.closed_accounts(db)
            for user_id in accounts:
                print(user_id)
                if args.apply:
                    file_deletions.enqueue_account(db, user_id)
            db.commit()
            print(f"{len(accounts)} closed account(s) with stored files" + (", queued." if args.apply else ". Nothing changed."))
            return
        report = file_deletions.retention_report(db, args.days)
        print(f"Posts deleted over {report['days']} days ago: {report['posts']} to delete, {report['bytes'] / 1e9:.2f} GB")
        for reason, count in report["held"].items():
            print(f"  kept as evidence ({reason}): {count}")
        print(f"  kept in total: {report['held_bytes'] / 1e9:.2f} GB. Nothing changed.")


if __name__ == "__main__":
    main()
