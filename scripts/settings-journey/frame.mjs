/** Settings revamp S2: the one frame on real settings pages (single h1, breadcrumb, open project picker, no Crew sheet). */
export const about = "One frame on settings pages";
export const fixture = "lived-in";

export const actions = [
  {
    name: "frame-settings",
    async run({ page, goto, shot, probes }) {
      const out = [];
      for (const path of ["/settings/telegram", "/settings/retention", "/people", "/spend", "/mode"]) {
        await goto(path);
        const facts = await page.evaluate(() => ({
          h1: document.querySelectorAll("h1").length,
          crew: document.querySelectorAll("[data-workspace-crew]").length,
          crumbs: [...document.querySelectorAll(".so-workspace-header .kit-crumbs li, .k-tb-ctx.k-crumbs")].map(li => li.textContent.trim()),
          picker: document.querySelector(".so-project-switch select")?.selectedOptions?.[0]?.textContent ?? null,
        }));
        if (facts.h1 !== 1) out.push({ probe: "one-h1", detail: `${path}: ${facts.h1} h1s` });
        if (facts.crew !== 0) out.push({ probe: "frame", detail: `${path}: the Crew sheet is on a settings page` });
        if (facts.crumbs.length === 0) out.push({ probe: "frame", detail: `${path}: missing breadcrumb` });
        if (facts.picker !== null && facts.picker !== "shop") out.push({ probe: "frame", detail: `${path}: the picker says ${facts.picker}, not the open project` });
        out.push(...await probes.noOverflow(page));
      }
      await shot("telegram");
      return out;
    },
  },
];
