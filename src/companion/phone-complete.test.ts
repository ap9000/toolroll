import { expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const hosts = /\b(?:on|at|in|from|to|using|via|with) (?:your |the |this |that |a )?(?:mac|computer|desktop)\b|\b(?:this computer|your computer|mac only|mac required|your mac['’]s dock)\b|\b(?:use|open|check|visit|go to|return to|switch to|need|unlock|restart|wake|requires?) (?:your |the |this |a )?(?:mac|computer|desktop)\b/i;
function inventory() {
  const found = [];
  for (const root of ["ios/ToolrollCompanion", "ios/ToolrollWidgets", "ios/Packages/ToolrollCompanionCore/Sources", "swift/ToolrollShared/Sources", "src"]) {
    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!/\.(swift|ts)$/.test(path) || /\.test\.ts$|^browser\//.test(path)) continue;
      const file = root + "/" + path;
      const body = readFileSync(file, "utf8");
      const surface = root !== "src" || /^(companion\/|needs-you|task-|work-|workflow-|server\/|notification|push|lead-|engine-chat|chat-card|decide-deck|protected-storage)/.test(path);
      const notification = /enqueueNotification|noteLifecycle|pushClass:|notify\(/;
      if (!surface && !notification.test(body)) continue;
      for (const [index, line] of body.split("\n").entries()) {
        if (/^\s*(?:\/\/|\/\*|\*)/.test(line) || !hosts.test(line)) continue;
        const words = line.trim();
        if (words.startsWith("-- ")) continue;
        if (!surface) {
          const lines = body.split("\n");
          if (!notification.test(lines.slice(Math.max(0, index - 24), index + 12).join("\n"))) continue;
        }
        const key = createHash("sha256").update(file + "\n" + words).digest("base64url").slice(0, 12);
        found.push({ file, line: index + 1, words, key });
      }
    }
  }
  return found;
}

// PHYSICAL. Pairing or restoring trust requires the code on an independent, trusted screen.
const physical = [
  "CompanionConnectionPolicy.swift 75@MoAZXBeFSoqV 76@29l-OIlVgk1x 77@_IusAEnpMZu5 78@dSuv96rf6wad 79@qK566k1QtqYJ 146@uzv7Melk7-Zj 172@kdXjNdvvSWp3 177@DgZwyFiF7c0-",
  "CompanionPaths.swift 46@763him_7ulZX 48@nQQju6K4TBaR",
  "CompanionWorkSource.swift 304@qE4dNWHBqmDc",
  "AppState.swift 1106@Mk7PGMVnx8Sj",
  "WelcomePairingView.swift 42@L5TeqUhBGH64 111@cV1ZND0unJxx 227@V8p0eXbzgI7Q 366@jMlapaap_mIR 385@t0JVvyCNXRYL 405@eugpRLPOJ4m1 422@_d3PJk7XNv2T 441@cHmpBp0UEeKp 467@6J7y128IIkCw 492@84CpBiXl-rEN 498@t8Hz-Kz0nBPj",
  "daemon.ts 413@f3nKiPqAOwAW 414@n1Ytn5I4L11V 416@C9LLic6-7r5n 1393@WLdqtlJSbxfm",
];

// Baseline line numbers help reviewers locate copy. Each pin binds its path and line contents,
// so removing one cannot pay for a new one. Delete retired pins as each slice ships.
const remaining = [
  "AgentSettings.swift 166@Yha5Y3Zwpf6p",
  "CanvasDataSource.swift 119@sOIrV3cRd4DI 123@SkiX68v9WBp7 127@wEuEXUkilr7m 131@yWq9075LophZ 135@TfLBMDnvcBSP 295@G29ge5Xw661j",
  "CompanionApprovals.swift 377@QR2Keio-ZeE7 412@JFen40hYO4hV 420@_15-lavuRYvV 422@XYg1D2b-NUyw 424@6wCwoGtSCGeL 462@DKxIQzj-TU0b 637@qhOFRfsXGxD_ 640@dfM6dMjk-Yac",
  "CompanionConnectionPolicy.swift 156@_FCgcwgxIt9R 158@DmFQzRcDR6hX 227@Hv622wuneXr0 233@yOYHtq4X5x9n 235@WbF03J1bFnGI 245@kLN8aniJdKlk 249@boGM6_lCMmC3",
  "CompanionDataSource.swift 341@mhZNhlDvfXea 345@RajD2H8DerBj 360@jdtuwjTxh9gx 364@GNQhxbUW0sqo 368@c-k1D99wJIcb 372@g_tcc31yuSp4 376@g_tcc31yuSp4 380@8v138fYEAXo8 384@nrDM1FezYWEV 388@YdM8pvFfaReT 394@YdM8pvFfaReT 400@k4cE-uzReShu 403@i1-ZUAAjU9Pl 406@i1-ZUAAjU9Pl 409@D0BigjCLDXnh 412@D0BigjCLDXnh 419@qtqYVJo0ZdrG 422@t9JO_e3mvjNJ 425@PBQ-rbdN3S2t 428@-ogMPcmsNIL6 432@erD47dyZBkW9 435@XNFMZn_wBcEx 443@irpKc90HYZo5 449@geaYoITKrJsq 453@F0b8fxYCBIeS 457@KbnX-L2W3GZ5 461@lSt5ehxZse6q",
  "CompanionDemoChat.swift 288@3BYYvVEwWWyn 292@rgqAoMni5hvJ 314@-WUguY1ivVIS",
  "CompanionFinish.swift 55@UWsEALIJbFsC 152@qHNOea7OqzgR 158@oZ4fqXw795hP",
  "CompanionFlow.swift 257@jXdlF_IrnniF 413@HP17uWOSHdoN 416@HP17uWOSHdoN 419@HP17uWOSHdoN 422@HP17uWOSHdoN 425@HP17uWOSHdoN 428@HP17uWOSHdoN 433@HP17uWOSHdoN 439@zoWLwzY29WW3 442@uxbzEbz81H-q 445@HP17uWOSHdoN 448@HP17uWOSHdoN 451@HP17uWOSHdoN",
  "CompanionMacs.swift 434@9kzaK4FqMktB",
  "CompanionPaths.swift 42@9qdi96alRB70",
  "CompanionRelease.swift 74@QroTOMpLvYgv 86@0jYw7r0HLc-5",
  "CompanionRoadmap.swift 707@pW8flQXvPIdV 710@7XnEfTrIgXE0 713@1RAvVOdyclgB 716@L60aS4dnfMFk 719@7sznrQNzSld0 722@AsOLegh0BxSp 725@N2foe8XPxT2m 728@q6CiZ10FdzJK 731@7BZzIFWEHgDb 734@727ZR--S6Xmj 737@tUO59J4Scooy",
  "CompanionUpdate.swift 473@MdnoHYZdpVrb 485@MdnoHYZdpVrb 497@MdnoHYZdpVrb 506@MdnoHYZdpVrb 515@MdnoHYZdpVrb",
  "CompanionWork.swift 303@GlO6vUfminbI",
  "CompanionWorkSource.swift 158@yTPzx4ziiLno",
  "DemoTurbo.swift 21@rwp-qgblvUx_",
  "ThreadStatus.swift 241@OeU5AOXgDrdb 272@HCtB9q3wRlK8",
  "AgentSignInView.swift 153@1hTUgMoKvxkO 241@3iNhWJvqRWNO",
  "AgentsModelsView.swift 250@spnBWGb0a2zd 292@YarwME5Dn8h4 324@LZ72UtDBy7G4",
  "AppState.swift 619@NaVUpia2Wh9u 2873@A2GtzvTGWuMi 3172@xLLPMxOdqOcN 4599@ehDN9ng4JTNU 4600@kLgmCD8_XG8G 5329@jhCZywUuajca 5518@Jez7JsjvWYw3",
  "BrowserViews.swift 131@h3qk8RPmKUkl 143@seY4YGS7s3H3 163@GovjdYKkduZa 336@BaqPFIp7_T8z 488@IuJY9P0LXnYO 616@FVnRrBrG4Ff3 656@hzPmcerSfybT",
  "CanvasStore.swift 257@Zxba1MR1ESRs 282@OAAY4wsPL_qh",
  "CanvasViewer.swift 269@2tORpA_Mxl3d 521@h2Ac2456cwky 526@ZrjPBdUWes1p 530@usAwEVuMe8ms 624@nTJCrlOzm1Ae",
  "CanvasViews.swift 99@VcYbkmy-JC6y 105@G1FheFY5J86h 122@kyHXTFvi0LA5 159@hL79hxIngHdx 221@RnvkYvv-3DiD 234@R9nvvdJsuDkq 239@QN7PIUDW3dRH 246@EphtaiROdFcA 282@XX0O5-ZY7ECv 314@-JhYuaLtv6OA 358@WxfCJdXtAUkL 364@_n3d8MHQePFP",
  "ChatCardView.swift 141@AtLUNyODtOdV",
  "ChatMessageRow.swift 415@awi90B31Ie8m 435@_VYYCbCZ8GYx",
  "DiffFileView.swift 231@3A6Mjso6Y6qB 347@SYkMn-kuyf43 369@an5mpxjEJIbm",
  "DirectChatView.swift 613@FD1z0uAfOWUf 990@GITv4kupFZga 1425@6HnIUKsDzdYt",
  "FinishViews.swift 59@3Gzr4Crl5NT5 196@7ErsuVAl8JuM 313@pbQI2uNOj9qQ",
  "InteractiveTerminalView.swift 1121@ZWzQyrvwuPXs",
  "IPadRootView.swift 938@DVG8amT-xpTp",
  "LeadChatModel.swift 724@IOoGL9H9I75T 1239@-tEhg7akXsz4 1839@MlFFK5Z1cjhS 1852@ERo91CyM_f2d",
  "LeadChatView.swift 745@0yEN3Y_dllZJ 798@0KC-aBX0LAiy 1179@dZAFST3IzRx8 2141@nFvmNYlqFLIF",
  "LiveWatchView.swift 577@WaFbVDAQbzz_",
  "MacSwitcher.swift 143@iVzTeqGhEh1l",
  "NewTaskView.swift 54@XD1CXHZbn12B",
  "PasskeyManager.swift 30@ZDBTbB3IDg1d",
  "RoadmapView.swift 334@6-qCbnKEDvmV",
  "SettingsView.swift 144@p0sJAz2rfnVI 384@Buc8YfYiFVzX 433@xLw4IHEVLi5W 554@-IjOlSqNVnEG",
  "SystemRoutes.swift 288@d-NP7v6GscYs 319@FbFFB9an7lcT 336@hYeBriuz2g3g",
  "TaskDetailView.swift 469@lkXpcN_Wy0ps 1411@ZrQ4Us1mqFiZ 1729@5svvFNtvblnp 3593@7fSKq-66vzti",
  "TerminalsListView.swift 69@uPKeQCeytT64 233@occFTn7I17_j",
  "UpdateSheet.swift 103@A6NUI78vGixW",
  "WorkInboxView.swift 333@kvF_vT2AGwVk 1769@SUQdnUaoOE3O 2014@e8B4rh3oCXQb 2211@3l2aRtHfhMu7",
  "claim.ts 1339@vpBq8V59yFxy 1353@OIJQSezED4Q4",
  "actions.ts 123@5V19291vr58b 242@XFJ-ARJenBQ6 425@wZnLOi-_eKQ- 459@tCGovZ9geS5E 566@MpNPB5E8Jw4M 729@Qy5TkhnDWWTe 777@Ue55AN1bZeqg 1003@Dx30zJDMQjx0 1470@ol4EFJ--R6eh 1474@NrnYt2By4AQo",
  "agents.ts 103@PReH1gfqvYn7",
  "attachments.ts 540@ZFaiwy6q33sH 552@7r3eU8jETpjf 847@Dupcehrqi5Yz 937@XA68MN3wb8WU 983@EQ603NZSOz8B 984@LDU3fXwoe5gz 1009@IeJ-0421HrpV",
  "canvas-pages.ts 35@1QAcusWNPpka",
  "canvas.ts 120@xKYT3sOWBJfc 144@HT4nHP_Z7In1 255@zSQYhdOesvp9 279@8txgdegWZDp2 503@jzcvKT5agI2g",
  "chat.ts 439@PdHJ9N0FfWeh 482@X6yfJnJUhiNc 641@C5hNvddvmZjU 740@uU6c9GsnDCU4 798@1ekc1VKms_lk 828@bS-kS8aIV6af 842@UMw1aEMTxCPQ 1152@RYGGmc5Vqt2U",
  "daemon.ts 1739@3HKEvCWE1bUB 1742@yQYUlQWkPDpI 1822@CERlAshiwpM1",
  "direct-chat.ts 557@oeNSjXTlgR0T 619@oeNSjXTlgR0T 700@oeNSjXTlgR0T",
  "flow-card.ts 84@pj9SOt2L40b- 98@CpNwoi5qbO0F 109@3dUPuiD2JOQY",
  "passkey-gate.ts 192@ELgHCaW1_pU1",
  "push.ts 233@36ACWa1gw0Rv",
  "reads.ts 652@O8SWqbxHHMSr 762@cmHfQW7-Of5j 865@O8SWqbxHHMSr 966@ud8KyFmGMI50",
  "roadmap.ts 338@XQxtXEAuABDc 345@eKnEtQnudNqo",
  "service.ts 109@fCcIR3hMZjsr 113@FkTrmfhSp5md 150@v8-SCMRnfwww 369@t43ZFfrZMa22 370@94ZvONX3rnwO",
  "update.ts 102@Bp23pvr2qHp4",
  "work.ts 139@DC_vTRSkMqwV 142@R0UIu08YetPO 144@FRIkPUtmQliW 193@pvmJ24m3Nv4b 412@wyeW0t5sVMos 423@WoIMOdhBOZJy",
  "lead-capabilities.ts 96@LGmrorwFSyyR 192@EUlqyuF3bg8-",
  "lead-failure-copy.ts 27@N4bqgAai4J49 31@e_GGaeHjh_eq",
  "lead-tools.ts 867@gF1qaO01oldO 1507@XT9twKSzv1DF 1517@Vb4V1O7iCzIS 1587@4Mgy_E0Am7IM 2675@LTF58zNAl_Pt 3157@jb4j5Ba6BIVh 3160@Mq2RYb__D1V4 4254@Mq2RYb__D1V4",
  "lead-unstick.ts 24@on_MvrLZ64As",
  "model-catalog.ts 443@U56rCroEQn28",
  "needs-you.ts 69@WckiQP2IG-g4 192@fu2cH7nhvc7c 322@Y6hQeekBsJRH",
  "releases.ts 141@RF_Ws7MGQn3H",
  "bare-auth-pages.ts 115@Bl5AHVwNb8b0 117@dFfITdKwkGoP 118@JumAWaIcyUCr 175@SRZQ5BbGVRsP 262@I7KA9PglVZ_6 263@VBkVRSRIRnWG 265@6hKfRRM6f5JS",
  "canvas.ts 33@iUNdeiX4ZNXv 35@liYMWxkNYZFk",
  "direct-chat.ts 129@quXPBbIW6DJO",
  "engine-api.ts 775@e9m1AxBULS4G",
  "flows.ts 851@zn5l3BQwApG8",
  "one-time-secret.ts 676@-Y5J9XT_11C9",
  "pages.ts 418@qHntWy5sHicH 419@pDDrMTvCCFsa 789@KMGJATbNAq1z 1956@gw8AEtiaNHN8",
  "people-tokens.ts 372@LCnwWphJSZp9 401@CO3MGJnU_uUu",
  "route-table.ts 406@GyBHLwkknRmc 1158@kwaNTrfl8ltb",
  "settings-computers.ts 92@tPpK3UAnMccP",
  "settings-phone.ts 147@DB4MsTETpK5K 633@-FLtjuGk55Wt",
  "settings-sections.ts 337@hoSKYZsC7UIl 365@UajrMgjoOgn2 366@-IfzZu2hWWo9 448@RUKx72U6m_vy 461@28pEuadeC4WY 473@Mm4lPjwgeeZ9 663@sRhgq_s9uJvU 680@rcHRRhurjMC5 711@6RQAdhRZfj3Z",
  "settings.ts 378@-292uZx15JzG 789@cSUe7CI5g6Il 907@hLu0M3dukFOU 1130@nZ5c1WrKbSmL 1815@XWsftKtBoyWh 1818@kFij3JKOJEFD 1912@MU48DblqAWJm 1924@Lw21z8bONQFS 2002@wfKqnwAFlSol 2748@oITcyK11oPNI 2903@9EbMNNVozu5O 2904@bWJFpXLHruJ6 3018@bCA0blaxTRin 3053@roc6nZMwFLwX 3680@lNa_cG9-uuhi 4174@LNF_GDj6SEd2 4760@O3aM6gjEtRXQ 4761@acfGAqfQwVg5 5349@axqrB05_MloP",
  "shared-browser.ts 514@eATzjS6G9CxE 529@rqAYdHnI5w9z",
  "task-view-data.ts 480@jo2vOE65LOIK",
  "task-views.ts 1582@XNn1a2mzDjbE",
  "tasks.ts 1345@uHiKakM8wNFQ",
  "terminals.ts 102@wPw31AqQACzh 303@U5l501o547qa 359@U5l501o547qa",
  "task-control.ts 284@X1w2GROnwRmY",
  "task-projection.ts 224@4iOYJaBIFjCZ 228@exRFOQewdsxa",
  "workflow-adjust.ts 116@iUNTKczL0Eyf 119@dSlMS4k7INcn 228@7y0PFtzG6W2g 236@UFIawwjO3MwM 248@BPGvnmb-sslF 376@1-jH-sOgA9xh 378@tluPipokiaq_ 379@kux6Lv1mmSsK",
  "workflow-change.ts 47@2uUoXbbsz7_Q",
  "workflow-edit.ts 125@A1KpA-a6_4Zl",
  "workflow-intent.ts 35@CQ6waJyyM6F2",
  "workflow-terms.ts 19@eDFH3WLxNdzF",
  "workflow-try.ts 344@do_tgkanMEWh 368@4iJEvDwbcrJJ",
  "DirectSecretEntry.swift 70@poWG1hTprYYt 76@y3CynOu5iJXf 87@AfLtq6MobKTD 89@JZs2qp0QN6Lu 113@5RMbofZcznuy 114@7CULNySuEDod 115@wiGX2-GxXdXy",
  "TurboWords.swift 2@EaaogE7gAeqh",
  "DesignTokens.swift 526@8pmI133-DdxZ 533@x9ZVWboOuXql 546@vEwOxOqYJ1p4",
  "WorkflowAdjustViews.swift 137@09X2s4_tx_hn 148@o3aVGDMUlQYj 194@ZnlDQv51Hv_J 199@hUAvmDhNCLha",
  "WorkflowEditor.swift 424@qdYqo7feXHl7 459@2Pw3jj-D_-Jm 460@f8rOkin3dqfB",
  "WorkflowIntentModel.swift 226@vBtco7P_43m5 244@z2tmB3GP6DXQ",
  "WorkflowIntentPage.swift 286@hRLKMcZmcR6R 290@a-I5fEuguYEc 389@OVOolxHP-HOS",
  "WorkflowSheet.swift 266@LTORiw7BhEts 440@UpxjX8Q5TTj5",
];

test("phone actions and refusals add no directions to another computer", () => {
  const pins = (rows: string[]) => rows.flatMap(row => row.split(" ").slice(1));
  expect(pins(remaining).length).toBeLessThanOrEqual(388);
  const allowed = pins([...physical, ...remaining]);
  const added: string[] = [];
  for (const { file, line, words, key } of inventory()) {
    const index = allowed.findIndex(pin => pin.endsWith("@" + key));
    if (index < 0) added.push(`${file}:${line} ${words}`);
    else allowed.splice(index, 1);
  }
  expect(added).toEqual([]);
  expect(allowed, "Remove retired handoffs").toEqual([]);
});
