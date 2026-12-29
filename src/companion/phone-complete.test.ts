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
  "CompanionWorkSource.swift 191@qE4dNWHBqmDc",
  "AppState.swift 943@Mk7PGMVnx8Sj",
  "WelcomePairingView.swift 42@L5TeqUhBGH64 111@cV1ZND0unJxx 227@V8p0eXbzgI7Q 366@jMlapaap_mIR 385@t0JVvyCNXRYL 405@eugpRLPOJ4m1 422@_d3PJk7XNv2T 441@cHmpBp0UEeKp 467@6J7y128IIkCw 492@84CpBiXl-rEN 498@t8Hz-Kz0nBPj",
  "daemon.ts 399@f3nKiPqAOwAW 400@n1Ytn5I4L11V 402@C9LLic6-7r5n 1364@WLdqtlJSbxfm",
];

// Baseline line numbers help reviewers locate copy. Each pin binds its path and line contents,
// so removing one cannot pay for a new one. Delete retired pins as each slice ships.
const remaining = [
  "AgentSettings.swift 151@Yha5Y3Zwpf6p",
  "CanvasDataSource.swift 117@sOIrV3cRd4DI 121@SkiX68v9WBp7 125@wEuEXUkilr7m 129@yWq9075LophZ 133@TfLBMDnvcBSP 288@G29ge5Xw661j",
  "CompanionApprovals.swift 365@QR2Keio-ZeE7 400@JFen40hYO4hV 408@_15-lavuRYvV 410@XYg1D2b-NUyw 412@6wCwoGtSCGeL 450@DKxIQzj-TU0b 625@qhOFRfsXGxD_ 628@dfM6dMjk-Yac",
  "CompanionConnectionPolicy.swift 156@_FCgcwgxIt9R 158@DmFQzRcDR6hX 227@Hv622wuneXr0 233@yOYHtq4X5x9n 235@WbF03J1bFnGI 245@kLN8aniJdKlk 249@boGM6_lCMmC3",
  "CompanionDataSource.swift 326@mhZNhlDvfXea 330@RajD2H8DerBj 345@jdtuwjTxh9gx 349@GNQhxbUW0sqo 353@c-k1D99wJIcb 357@g_tcc31yuSp4 361@g_tcc31yuSp4 365@8v138fYEAXo8 369@nrDM1FezYWEV 373@YdM8pvFfaReT 377@YdM8pvFfaReT 383@k4cE-uzReShu 386@i1-ZUAAjU9Pl 389@i1-ZUAAjU9Pl 392@D0BigjCLDXnh 395@D0BigjCLDXnh 402@qtqYVJo0ZdrG 405@t9JO_e3mvjNJ 408@PBQ-rbdN3S2t 411@-ogMPcmsNIL6 415@erD47dyZBkW9 418@XNFMZn_wBcEx 426@irpKc90HYZo5 432@geaYoITKrJsq 436@F0b8fxYCBIeS 440@KbnX-L2W3GZ5 444@lSt5ehxZse6q",
  "CompanionDecideDeck.swift 180@g6SQVG4M7gwd",
  "CompanionDemoChat.swift 288@3BYYvVEwWWyn 292@rgqAoMni5hvJ 314@-WUguY1ivVIS",
  "CompanionFinish.swift 55@UWsEALIJbFsC 57@gpGyAY45mlLc 153@qHNOea7OqzgR 159@oZ4fqXw795hP",
  "CompanionFlow.swift 211@jXdlF_IrnniF 367@HP17uWOSHdoN 370@HP17uWOSHdoN 373@HP17uWOSHdoN 376@HP17uWOSHdoN 379@HP17uWOSHdoN 382@HP17uWOSHdoN 385@HP17uWOSHdoN 391@zoWLwzY29WW3 394@uxbzEbz81H-q 397@HP17uWOSHdoN 400@HP17uWOSHdoN 403@HP17uWOSHdoN",
  "CompanionMacs.swift 434@9kzaK4FqMktB",
  "CompanionPaths.swift 42@9qdi96alRB70",
  "CompanionRelease.swift 74@QroTOMpLvYgv 86@0jYw7r0HLc-5",
  "CompanionRoadmap.swift 707@pW8flQXvPIdV 710@7XnEfTrIgXE0 713@1RAvVOdyclgB 716@L60aS4dnfMFk 719@7sznrQNzSld0 722@AsOLegh0BxSp 725@N2foe8XPxT2m 728@q6CiZ10FdzJK 731@7BZzIFWEHgDb 734@727ZR--S6Xmj 737@tUO59J4Scooy",
  "CompanionUpdate.swift 473@MdnoHYZdpVrb 485@MdnoHYZdpVrb 497@MdnoHYZdpVrb 506@MdnoHYZdpVrb 515@MdnoHYZdpVrb",
  "CompanionWork.swift 285@GlO6vUfminbI",
  "CompanionWorkSource.swift 81@yTPzx4ziiLno",
  "DemoTurbo.swift 21@rwp-qgblvUx_",
  "ThreadStatus.swift 241@OeU5AOXgDrdb 272@HCtB9q3wRlK8",
  "AgentsModelsView.swift 199@_IH7zVQX8G0N 223@spnBWGb0a2zd 241@VwwNlV-WXZZ- 264@YarwME5Dn8h4 296@LZ72UtDBy7G4 396@p6VHRCT2B6x3",
  "AppState.swift 532@NaVUpia2Wh9u 2369@A2GtzvTGWuMi 2643@xLLPMxOdqOcN 2965@qqpnI7kd4qbp 3980@ehDN9ng4JTNU 3981@kLgmCD8_XG8G 4658@jhCZywUuajca 4775@Jez7JsjvWYw3 4789@fUr22xDDRutQ",
  "BrowserViews.swift 129@h3qk8RPmKUkl 132@QXVvyj033eTf 142@seY4YGS7s3H3 162@GovjdYKkduZa 335@BaqPFIp7_T8z 487@IuJY9P0LXnYO 615@FVnRrBrG4Ff3 655@hzPmcerSfybT",
  "CanvasStore.swift 257@Zxba1MR1ESRs 282@OAAY4wsPL_qh",
  "CanvasViewer.swift 268@2tORpA_Mxl3d 519@h2Ac2456cwky 523@ZrjPBdUWes1p 527@usAwEVuMe8ms 621@nTJCrlOzm1Ae",
  "CanvasViews.swift 98@VcYbkmy-JC6y 99@p_HlwxvWanWQ 102@G1FheFY5J86h 119@kyHXTFvi0LA5 156@hL79hxIngHdx 218@RnvkYvv-3DiD 231@R9nvvdJsuDkq 236@QN7PIUDW3dRH 243@EphtaiROdFcA 279@XX0O5-ZY7ECv 311@-JhYuaLtv6OA 355@WxfCJdXtAUkL 361@_n3d8MHQePFP",
  "ChatCardView.swift 120@AtLUNyODtOdV 184@KBfqf5Uwma8m 225@tRYHfXitD_oc",
  "ChatMessageRow.swift 384@awi90B31Ie8m 404@_VYYCbCZ8GYx",
  "DiffFileView.swift 230@3A6Mjso6Y6qB 346@SYkMn-kuyf43 368@an5mpxjEJIbm",
  "DirectChatView.swift 608@FD1z0uAfOWUf 955@GITv4kupFZga 1389@6HnIUKsDzdYt",
  "FinishViews.swift 59@3Gzr4Crl5NT5 193@7ErsuVAl8JuM 310@pbQI2uNOj9qQ",
  "InteractiveTerminalView.swift 1121@ZWzQyrvwuPXs",
  "IPadRootView.swift 947@DVG8amT-xpTp",
  "LeadChatModel.swift 683@IOoGL9H9I75T 1190@-tEhg7akXsz4 1757@MlFFK5Z1cjhS 1770@ERo91CyM_f2d",
  "LeadChatView.swift 536@oVmgfSzeg4Xy 537@hDRaEhOVxhKW 734@0yEN3Y_dllZJ 777@5cAoToulZuaK 797@gVXlOQPrYF82 798@6t0kWA-dIvlx 1133@8Jh_Haq0g25s 1136@0KC-aBX0LAiy 1192@dZAFST3IzRx8 1428@_eFG0P_OnbBP 1430@tBTH5FtXHwZn 1432@auJZ6XenhJq0 2083@nFvmNYlqFLIF",
  "LiveWatchView.swift 561@WaFbVDAQbzz_",
  "MacSwitcher.swift 143@iVzTeqGhEh1l",
  "NewTaskView.swift 57@XD1CXHZbn12B",
  "PasskeyManager.swift 30@ZDBTbB3IDg1d",
  "RoadmapView.swift 330@6-qCbnKEDvmV",
  "SettingsView.swift 141@p0sJAz2rfnVI 379@Buc8YfYiFVzX 422@xLw4IHEVLi5W 554@-IjOlSqNVnEG 649@MWnz6z5FqByA 656@tAyx7i3e8_kk",
  "SystemRoutes.swift 194@d-NP7v6GscYs 225@FbFFB9an7lcT 242@hYeBriuz2g3g",
  "TaskDetailView.swift 235@tP308NGFneWM 401@lkXpcN_Wy0ps 1336@ZrQ4Us1mqFiZ 1562@5svvFNtvblnp 3305@CR0sqRQGGIlP 3357@7fSKq-66vzti",
  "TerminalsListView.swift 64@uPKeQCeytT64 130@i3aIk8VEPPXG 223@occFTn7I17_j",
  "UpdateSheet.swift 81@A6NUI78vGixW",
  "WorkInboxView.swift 304@kvF_vT2AGwVk 1637@SUQdnUaoOE3O 1865@e8B4rh3oCXQb 2049@3l2aRtHfhMu7",
  "claim.ts 1338@vpBq8V59yFxy 1352@OIJQSezED4Q4",
  "actions.ts 120@5V19291vr58b 239@XFJ-ARJenBQ6 413@wZnLOi-_eKQ- 439@tCGovZ9geS5E 528@MpNPB5E8Jw4M 688@Qy5TkhnDWWTe 736@Ue55AN1bZeqg 955@Dx30zJDMQjx0 1398@ol4EFJ--R6eh 1402@NrnYt2By4AQo",
  "agents.ts 90@PReH1gfqvYn7",
  "attachments.ts 540@ZFaiwy6q33sH 552@7r3eU8jETpjf 847@Dupcehrqi5Yz 937@XA68MN3wb8WU 983@EQ603NZSOz8B 984@LDU3fXwoe5gz 1009@IeJ-0421HrpV",
  "canvas-pages.ts 35@1QAcusWNPpka",
  "canvas.ts 120@xKYT3sOWBJfc 144@HT4nHP_Z7In1 255@zSQYhdOesvp9 279@8txgdegWZDp2 503@jzcvKT5agI2g",
  "chat.ts 290@emgWvLW0N_S0 306@4kWM5ZyhjyTm 436@PdHJ9N0FfWeh 479@X6yfJnJUhiNc 635@C5hNvddvmZjU 726@uU6c9GsnDCU4 781@1ekc1VKms_lk 811@bS-kS8aIV6af 825@UMw1aEMTxCPQ 1135@RYGGmc5Vqt2U",
  "daemon.ts 1708@3HKEvCWE1bUB 1711@yQYUlQWkPDpI 1771@CERlAshiwpM1",
  "direct-chat.ts 290@SGLBY4ud_7Ix 298@tFGo4ZqS-cvi 299@4e7kl9y9fSm7 561@oeNSjXTlgR0T 569@AOQ2hOlen1OU 623@oeNSjXTlgR0T 700@oeNSjXTlgR0T",
  "flow-card.ts 84@pj9SOt2L40b- 98@CpNwoi5qbO0F 109@3dUPuiD2JOQY",
  "passkey-gate.ts 194@ELgHCaW1_pU1",
  "push.ts 231@36ACWa1gw0Rv",
  "reads.ts 603@O8SWqbxHHMSr 693@cmHfQW7-Of5j 796@O8SWqbxHHMSr 897@ud8KyFmGMI50",
  "roadmap.ts 338@XQxtXEAuABDc 345@eKnEtQnudNqo",
  "service.ts 109@fCcIR3hMZjsr 113@FkTrmfhSp5md 150@v8-SCMRnfwww 369@t43ZFfrZMa22 370@94ZvONX3rnwO",
  "update.ts 102@Bp23pvr2qHp4",
  "work.ts 128@DC_vTRSkMqwV 131@R0UIu08YetPO 133@FRIkPUtmQliW 181@pvmJ24m3Nv4b 388@wyeW0t5sVMos 399@WoIMOdhBOZJy",
  "lead-capabilities.ts 95@LGmrorwFSyyR 187@EUlqyuF3bg8-",
  "lead-failure-copy.ts 27@N4bqgAai4J49 30@e_GGaeHjh_eq",
  "lead-tools.ts 860@gF1qaO01oldO 1467@XT9twKSzv1DF 1476@Vb4V1O7iCzIS 1546@4Mgy_E0Am7IM 2622@LTF58zNAl_Pt 3104@jb4j5Ba6BIVh 3107@Mq2RYb__D1V4 3999@Mq2RYb__D1V4",
  "lead-unstick.ts 24@on_MvrLZ64As",
  "model-catalog.ts 454@U56rCroEQn28",
  "needs-you.ts 67@WckiQP2IG-g4 194@fu2cH7nhvc7c 323@Y6hQeekBsJRH",
  "releases.ts 141@RF_Ws7MGQn3H",
  "bare-auth-pages.ts 115@Bl5AHVwNb8b0 117@dFfITdKwkGoP 118@JumAWaIcyUCr 175@SRZQ5BbGVRsP 262@I7KA9PglVZ_6 263@VBkVRSRIRnWG 265@6hKfRRM6f5JS",
  "canvas.ts 33@iUNdeiX4ZNXv 35@liYMWxkNYZFk",
  "direct-chat.ts 128@quXPBbIW6DJO",
  "engine-api.ts 739@e9m1AxBULS4G",
  "flows.ts 845@zn5l3BQwApG8",
  "one-time-secret.ts 676@-Y5J9XT_11C9",
  "pages.ts 408@qHntWy5sHicH 409@pDDrMTvCCFsa 779@KMGJATbNAq1z 1937@gw8AEtiaNHN8",
  "people-tokens.ts 372@LCnwWphJSZp9 401@CO3MGJnU_uUu",
  "route-table.ts 406@GyBHLwkknRmc 1157@kwaNTrfl8ltb",
  "settings-computers.ts 92@tPpK3UAnMccP",
  "settings-phone.ts 147@DB4MsTETpK5K 601@-FLtjuGk55Wt",
  "settings-sections.ts 337@hoSKYZsC7UIl 365@UajrMgjoOgn2 366@-IfzZu2hWWo9 448@RUKx72U6m_vy 461@28pEuadeC4WY 473@Mm4lPjwgeeZ9 663@sRhgq_s9uJvU 680@rcHRRhurjMC5 711@6RQAdhRZfj3Z",
  "settings.ts 374@-292uZx15JzG 785@cSUe7CI5g6Il 903@hLu0M3dukFOU 1121@nZ5c1WrKbSmL 1799@XWsftKtBoyWh 1802@kFij3JKOJEFD 1890@MU48DblqAWJm 1902@Lw21z8bONQFS 1979@wfKqnwAFlSol 2725@oITcyK11oPNI 2880@9EbMNNVozu5O 2881@bWJFpXLHruJ6 2987@bCA0blaxTRin 3022@roc6nZMwFLwX 3586@lNa_cG9-uuhi 4080@LNF_GDj6SEd2 4657@O3aM6gjEtRXQ 4658@acfGAqfQwVg5 5246@axqrB05_MloP",
  "shared-browser.ts 514@eATzjS6G9CxE 529@rqAYdHnI5w9z",
  "task-view-data.ts 494@jo2vOE65LOIK",
  "task-views.ts 1578@XNn1a2mzDjbE",
  "tasks.ts 1337@uHiKakM8wNFQ",
  "terminals.ts 102@wPw31AqQACzh 303@U5l501o547qa 359@U5l501o547qa",
  "task-control.ts 283@X1w2GROnwRmY",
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
