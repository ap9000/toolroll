# Roadmap

A ranked list of roadmap items a person can add, order and turn into tasks.

## Sub-features
- Empty state "No roadmap items" with **New item**.
- Item menu.

## How to get to it (user POV)
Open the Roadmap from the console navigation or go to `/roadmap`.

## Driving it with Playwright
`drive --feature roadmap` opens `/roadmap` and screenshots desktop and phone.

## Gotchas
A fresh install has no items, so this proves the empty state only. Add an item through **New item** when the change touches item rows.
