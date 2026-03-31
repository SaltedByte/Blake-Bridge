#!/bin/bash
# AGI script to check caller ID against whitelist
# Sets ALLOWED=1 if the caller is in the whitelist

# Read AGI environment variables from stdin
while read line; do
    [ -z "$line" ] && break
done

CALLERID="$1"
WHITELIST_FILE="/etc/asterisk/whitelist.txt"

ALLOWED=0

if [ -f "$WHITELIST_FILE" ]; then
    while IFS= read -r number; do
        # Strip whitespace and skip empty lines/comments
        number=$(echo "$number" | tr -d '[:space:]')
        [ -z "$number" ] && continue
        [[ "$number" == \#* ]] && continue

        # Normalize: strip leading +1 or 1 for comparison
        norm_whitelist=$(echo "$number" | sed 's/^\+1//' | sed 's/^1//')
        norm_caller=$(echo "$CALLERID" | sed 's/^\+1//' | sed 's/^1//')

        if [ "$norm_whitelist" = "$norm_caller" ]; then
            ALLOWED=1
            break
        fi
    done < "$WHITELIST_FILE"
fi

# Set the channel variable
echo "SET VARIABLE ALLOWED $ALLOWED"
