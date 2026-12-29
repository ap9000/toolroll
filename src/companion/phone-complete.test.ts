import { expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const hosts = /\b(?:on|at|in|from|to|using|via|with|use|open|check|visit|need|unlock|restart|wake|requires?)\s+(?:(?:your|the|this|that|a)\s+)?(?:macOS|mac|computer|desktop|laptop|console|web)\b|\b(?:(?:this|your)\s+computer|mac\s+(?:only|required)|your\s+mac['’]s\s+dock)\b/i;

// Keep character offsets so that a match across literals pins every contributing line.
function directions(body: string) {
  const normalized = body
    .replace(/^[ \t]*(?:\/\/|\/\*|\*|-- )[^\n]*/gm, part => " ".repeat(part.length))
    .replace(/["'`]\s*\+\s*["'`]/g, part => " ".repeat(part.length))
    .replace(/\\[nrt]/g, "  ")
    .replace(/\\(?=\r?\n)/g, " ")
    .replace(/(?:\\\(|\$\{)[\w.]*?(?:mac|computer|desktop|laptop|console|web)[\w.]*[)}]/gi, part => "mac".padEnd(part.length));
  const matches = new Map<number, string>();
  for (const match of normalized.matchAll(new RegExp(hosts, "gi"))) {
    const at = match.index;
    const start = body.lastIndexOf("\n", at) + 1;
    const end = body.indexOf("\n", at + match[0].length);
    const line = body.slice(0, start).split("\n").length;
    const words = body.slice(start, end < 0 ? undefined : end).trim();
    if (words.length > (matches.get(line)?.length ?? 0)) matches.set(line, words);
  }
  return matches;
}

function inventory() {
  const found = [];
  for (const root of ["ios/ToolrollCompanion", "ios/ToolrollWidgets", "ios/Shared", "ios/ToolrollShareExtension",
    "ios/Packages/ToolrollCompanionCore/Sources", "swift/ToolrollShared/Sources", "src"]) {
    for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!/\.(swift|tsx?)$/.test(path) || /\.test\.tsx?$|^browser\//.test(path)) continue;
      const file = root + "/" + path;
      for (const [line, words] of directions(readFileSync(file, "utf8"))) {
        const key = createHash("sha256").update(file + "\n" + words).digest("base64url").slice(0, 12);
        found.push({ file, line, words, key });
      }
    }
  }
  return found;
}

// PHYSICAL. Pairing or restoring trust requires the code on an independent, trusted screen.
const physical = [
  "CompanionConnectionPolicy.swift 75@MoAZXBeFSoqV 76@29l-OIlVgk1x 77@_IusAEnpMZu5 78@dSuv96rf6wad 79@qK566k1QtqYJ 146@uzv7Melk7-Zj 172@kdXjNdvvSWp3 177@DgZwyFiF7c0-",
  "CompanionPaths.swift 46@763him_7ulZX 48@nQQju6K4TBaR",
  "CompanionWorkSource.swift 389@qE4dNWHBqmDc",
  "AppState.swift 1188@Mk7PGMVnx8Sj",
  "WelcomePairingView.swift 42@L5TeqUhBGH64 111@cV1ZND0unJxx 227@V8p0eXbzgI7Q 366@jMlapaap_mIR 385@t0JVvyCNXRYL 405@eugpRLPOJ4m1 422@_d3PJk7XNv2T 441@cHmpBp0UEeKp 467@6J7y128IIkCw 492@84CpBiXl-rEN 498@t8Hz-Kz0nBPj",
  "daemon.ts 414@f3nKiPqAOwAW 415@n1Ytn5I4L11V 417@C9LLic6-7r5n 1394@WLdqtlJSbxfm",
];

// Baseline line numbers help reviewers locate copy. Each pin binds its path and line contents,
// so removing one cannot pay for a new one. Delete retired pins as each slice ships.
const remaining = [
  "AgentSettings.swift 190@Yha5Y3Zwpf6p",
  "CanvasDataSource.swift 133@4n-MY4_8zRkJ 141@sOIrV3cRd4DI 145@SkiX68v9WBp7 149@wEuEXUkilr7m 153@yWq9075LophZ 157@TfLBMDnvcBSP 317@G29ge5Xw661j",
  "CompanionApprovals.swift 377@QR2Keio-ZeE7 427@JFen40hYO4hV 435@_15-lavuRYvV 437@XYg1D2b-NUyw 439@6wCwoGtSCGeL 664@qhOFRfsXGxD_ 667@dfM6dMjk-Yac",
  "CompanionConnectionPolicy.swift 156@_FCgcwgxIt9R 158@DmFQzRcDR6hX 227@Hv622wuneXr0 233@yOYHtq4X5x9n 235@WbF03J1bFnGI 245@kLN8aniJdKlk 249@boGM6_lCMmC3",
  "CompanionDataSource.swift 350@mhZNhlDvfXea 354@RajD2H8DerBj 369@jdtuwjTxh9gx 373@GNQhxbUW0sqo 377@c-k1D99wJIcb 385@g_tcc31yuSp4 389@g_tcc31yuSp4 400@pvAuI3i2pqir 404@8v138fYEAXo8 408@nrDM1FezYWEV 412@YdM8pvFfaReT 418@YdM8pvFfaReT 424@k4cE-uzReShu 436@i1-ZUAAjU9Pl 439@i1-ZUAAjU9Pl 442@D0BigjCLDXnh 445@D0BigjCLDXnh 452@qtqYVJo0ZdrG 455@t9JO_e3mvjNJ 458@PBQ-rbdN3S2t 461@-ogMPcmsNIL6 465@erD47dyZBkW9 468@XNFMZn_wBcEx 476@irpKc90HYZo5 486@geaYoITKrJsq 490@F0b8fxYCBIeS 494@KbnX-L2W3GZ5 498@lSt5ehxZse6q 734@pvAuI3i2pqir",
  "CompanionDemoChat.swift 288@3BYYvVEwWWyn 292@rgqAoMni5hvJ 314@-WUguY1ivVIS",
  "CompanionFinish.swift 55@UWsEALIJbFsC",
  "CompanionFlow.swift 262@jXdlF_IrnniF 418@HP17uWOSHdoN 421@HP17uWOSHdoN 424@HP17uWOSHdoN 427@HP17uWOSHdoN 430@HP17uWOSHdoN 433@HP17uWOSHdoN 438@HP17uWOSHdoN 444@zoWLwzY29WW3 447@uxbzEbz81H-q 450@HP17uWOSHdoN 453@HP17uWOSHdoN 456@HP17uWOSHdoN",
  "CompanionMacs.swift 445@9kzaK4FqMktB",
  "CompanionPaths.swift 42@9qdi96alRB70",
  "CompanionRelease.swift 74@QroTOMpLvYgv 86@0jYw7r0HLc-5",
  "CompanionRoadmap.swift 707@pW8flQXvPIdV 710@7XnEfTrIgXE0 713@1RAvVOdyclgB 716@L60aS4dnfMFk 719@7sznrQNzSld0 722@AsOLegh0BxSp 725@N2foe8XPxT2m 728@q6CiZ10FdzJK 731@7BZzIFWEHgDb 734@727ZR--S6Xmj 737@tUO59J4Scooy",
  "CompanionUpdate.swift 473@MdnoHYZdpVrb 485@MdnoHYZdpVrb 497@MdnoHYZdpVrb 506@MdnoHYZdpVrb 515@MdnoHYZdpVrb",
  "CompanionWorkSource.swift 243@yTPzx4ziiLno",
  "DemoTurbo.swift 21@rwp-qgblvUx_",
  "ThreadStatus.swift 241@OeU5AOXgDrdb 272@HCtB9q3wRlK8",
  "AgentSignInView.swift 153@1hTUgMoKvxkO 241@3iNhWJvqRWNO",
  "AgentsModelsView.swift 261@spnBWGb0a2zd 304@YarwME5Dn8h4 336@LZ72UtDBy7G4",
  "AppState.swift 657@NaVUpia2Wh9u 3022@A2GtzvTGWuMi 3325@xLLPMxOdqOcN 4797@ehDN9ng4JTNU 4798@kLgmCD8_XG8G 5598@jhCZywUuajca 5865@Jez7JsjvWYw3",
  "BrowserViews.swift 131@h3qk8RPmKUkl 143@seY4YGS7s3H3 163@GovjdYKkduZa 367@BaqPFIp7_T8z 526@IuJY9P0LXnYO 688@FVnRrBrG4Ff3 728@hzPmcerSfybT",
  "CanvasStore.swift 264@Zxba1MR1ESRs 292@OAAY4wsPL_qh",
  "CanvasViewer.swift 278@2tORpA_Mxl3d 559@ZrjPBdUWes1p 568@19JStZ2JBdqp 578@fzYNahbfy6qP 586@nZI1Iu1x_RYH 588@RUSCYD4FlPG0 677@_3NXNxzRUZuy 678@-ieMf3kACSKj 722@sNdreXOAAVHK",
  "CanvasViews.swift 86@VcYbkmy-JC6y 92@G1FheFY5J86h 109@kyHXTFvi0LA5 146@hL79hxIngHdx 213@RnvkYvv-3DiD 226@R9nvvdJsuDkq 231@QN7PIUDW3dRH 238@EphtaiROdFcA 274@XX0O5-ZY7ECv 311@-JhYuaLtv6OA 355@WxfCJdXtAUkL 361@_n3d8MHQePFP",
  "ChatCardView.swift 143@AtLUNyODtOdV",
  "ChatMessageRow.swift 434@awi90B31Ie8m 454@_VYYCbCZ8GYx",
  "DirectChatView.swift 623@FD1z0uAfOWUf 1003@GITv4kupFZga 1436@6HnIUKsDzdYt",
  "InteractiveTerminalView.swift 1121@ZWzQyrvwuPXs",
  "IPadRootView.swift 937@DVG8amT-xpTp",
  "LeadChatModel.swift 735@IOoGL9H9I75T 1259@-tEhg7akXsz4 1871@MlFFK5Z1cjhS 1884@ERo91CyM_f2d",
  "LeadChatView.swift 860@0KC-aBX0LAiy 2229@nFvmNYlqFLIF",
  "LiveWatchView.swift 669@WaFbVDAQbzz_",
  "MacSwitcher.swift 143@iVzTeqGhEh1l",
  "NewTaskView.swift 87@XD1CXHZbn12B",
  "PasskeyManager.swift 30@ZDBTbB3IDg1d",
  "RoadmapView.swift 376@6-qCbnKEDvmV",
  "SettingsView.swift 148@p0sJAz2rfnVI 466@Buc8YfYiFVzX 524@xLw4IHEVLi5W 645@-IjOlSqNVnEG",
  "SystemRoutes.swift 288@d-NP7v6GscYs 319@FbFFB9an7lcT 336@hYeBriuz2g3g",
  "TerminalsListView.swift 69@uPKeQCeytT64 233@occFTn7I17_j 567@8_WButw8X3QL 570@MjTZAGG-htlu",
  "UpdateSheet.swift 103@A6NUI78vGixW",
  "WorkInboxView.swift 1816@SUQdnUaoOE3O 2063@e8B4rh3oCXQb 2260@3l2aRtHfhMu7",
  "claim.ts 1339@vpBq8V59yFxy 1353@OIJQSezED4Q4",
  "actions.ts 127@5V19291vr58b 241@XFJ-ARJenBQ6 426@wZnLOi-_eKQ- 460@tCGovZ9geS5E 570@MpNPB5E8Jw4M 762@Qy5TkhnDWWTe 810@Ue55AN1bZeqg 1068@Dx30zJDMQjx0 1566@ol4EFJ--R6eh 1570@NrnYt2By4AQo",
  "agents.ts 131@PReH1gfqvYn7",
  "attachments.ts 540@ZFaiwy6q33sH 552@7r3eU8jETpjf 847@Dupcehrqi5Yz 937@XA68MN3wb8WU 983@EQ603NZSOz8B 984@LDU3fXwoe5gz 1009@IeJ-0421HrpV",
  "canvas-pages.ts 35@1QAcusWNPpka",
  "canvas.ts 120@xKYT3sOWBJfc 144@HT4nHP_Z7In1 255@zSQYhdOesvp9 279@8txgdegWZDp2 504@DTX0QHqGIcys 532@jzcvKT5agI2g",
  "chat.ts 448@PdHJ9N0FfWeh 491@X6yfJnJUhiNc 655@C5hNvddvmZjU 768@uU6c9GsnDCU4 826@1ekc1VKms_lk 856@bS-kS8aIV6af 870@UMw1aEMTxCPQ 1180@RYGGmc5Vqt2U",
  "daemon.ts 1753@3HKEvCWE1bUB 1756@yQYUlQWkPDpI 1836@CERlAshiwpM1",
  "direct-chat.ts 559@oeNSjXTlgR0T 621@oeNSjXTlgR0T 702@oeNSjXTlgR0T",
  "flow-card.ts 92@pj9SOt2L40b- 104@CpNwoi5qbO0F 115@3dUPuiD2JOQY",
  "passkey-gate.ts 196@ELgHCaW1_pU1",
  "push.ts 234@36ACWa1gw0Rv",
  "reads.ts 813@cmHfQW7-Of5j 1028@ud8KyFmGMI50",
  "roadmap.ts 338@XQxtXEAuABDc 345@eKnEtQnudNqo",
  "service.ts 109@fCcIR3hMZjsr 113@FkTrmfhSp5md 150@v8-SCMRnfwww 369@t43ZFfrZMa22 370@94ZvONX3rnwO",
  "update.ts 102@Bp23pvr2qHp4",
  "work.ts 139@DC_vTRSkMqwV 142@R0UIu08YetPO 144@FRIkPUtmQliW 193@pvmJ24m3Nv4b 412@wyeW0t5sVMos 423@WoIMOdhBOZJy",
  "lead-capabilities.ts 96@LGmrorwFSyyR 192@EUlqyuF3bg8-",
  "lead-failure-copy.ts 27@N4bqgAai4J49 31@e_GGaeHjh_eq",
  "lead-tools.ts 867@gF1qaO01oldO 1507@XT9twKSzv1DF 1517@Vb4V1O7iCzIS 1587@4Mgy_E0Am7IM 2675@LTF58zNAl_Pt 3157@jb4j5Ba6BIVh 3160@Mq2RYb__D1V4 4254@Mq2RYb__D1V4",
  "lead-unstick.ts 24@on_MvrLZ64As",
  "model-catalog.ts 443@U56rCroEQn28",
  "needs-you.ts 70@WckiQP2IG-g4 238@fu2cH7nhvc7c 369@Y6hQeekBsJRH",
  "releases.ts 141@RF_Ws7MGQn3H",
  "bare-auth-pages.ts 115@Bl5AHVwNb8b0 117@dFfITdKwkGoP 118@JumAWaIcyUCr 175@SRZQ5BbGVRsP 262@I7KA9PglVZ_6 263@VBkVRSRIRnWG 265@6hKfRRM6f5JS",
  "canvas.ts 33@iUNdeiX4ZNXv 35@liYMWxkNYZFk",
  "direct-chat.ts 129@quXPBbIW6DJO",
  "engine-api.ts 797@e9m1AxBULS4G",
  "flows.ts 851@zn5l3BQwApG8",
  "one-time-secret.ts 676@-Y5J9XT_11C9",
  "pages.ts 418@qHntWy5sHicH 419@pDDrMTvCCFsa 789@KMGJATbNAq1z 1956@gw8AEtiaNHN8",
  "people-tokens.ts 372@LCnwWphJSZp9 401@CO3MGJnU_uUu",
  "route-table.ts 406@GyBHLwkknRmc 1158@kwaNTrfl8ltb",
  "settings-computers.ts 92@tPpK3UAnMccP",
  "settings-phone.ts 147@DB4MsTETpK5K 633@-FLtjuGk55Wt",
  "settings-sections.ts 337@hoSKYZsC7UIl 365@UajrMgjoOgn2 366@-IfzZu2hWWo9 448@RUKx72U6m_vy 461@28pEuadeC4WY 473@Mm4lPjwgeeZ9 663@sRhgq_s9uJvU 680@rcHRRhurjMC5 711@6RQAdhRZfj3Z",
  "settings.ts 378@-292uZx15JzG 790@cSUe7CI5g6Il 908@hLu0M3dukFOU 1131@nZ5c1WrKbSmL 1833@XWsftKtBoyWh 1836@kFij3JKOJEFD 1930@MU48DblqAWJm 1942@Lw21z8bONQFS 2020@wfKqnwAFlSol 2766@oITcyK11oPNI 2921@9EbMNNVozu5O 2922@bWJFpXLHruJ6 3036@bCA0blaxTRin 3071@roc6nZMwFLwX 3698@lNa_cG9-uuhi 4219@LNF_GDj6SEd2 4805@O3aM6gjEtRXQ 4806@acfGAqfQwVg5 5394@axqrB05_MloP",
  "shared-browser.ts 514@eATzjS6G9CxE 529@rqAYdHnI5w9z",
  "task-view-data.ts 481@jo2vOE65LOIK",
  "task-views.ts 1596@XNn1a2mzDjbE",
  "tasks.ts 1343@uHiKakM8wNFQ",
  "terminals.ts 102@wPw31AqQACzh 303@U5l501o547qa 359@U5l501o547qa",
  "task-control.ts 284@X1w2GROnwRmY",
  "task-projection.ts 224@4iOYJaBIFjCZ 228@exRFOQewdsxa",
  "workflow-adjust.ts 116@iUNTKczL0Eyf 119@dSlMS4k7INcn 228@7y0PFtzG6W2g 236@UFIawwjO3MwM 248@BPGvnmb-sslF 376@1-jH-sOgA9xh 378@tluPipokiaq_ 379@kux6Lv1mmSsK",
  "workflow-change.ts 47@2uUoXbbsz7_Q",
  "workflow-intent.ts 35@CQ6waJyyM6F2",
  "workflow-try.ts 344@do_tgkanMEWh 368@4iJEvDwbcrJJ",
  "DirectSecretEntry.swift 70@poWG1hTprYYt 76@y3CynOu5iJXf 87@AfLtq6MobKTD 89@JZs2qp0QN6Lu 113@5RMbofZcznuy 114@7CULNySuEDod 115@wiGX2-GxXdXy",
  "TurboWords.swift 2@EaaogE7gAeqh",
  "DesignTokens.swift 542@8pmI133-DdxZ 549@x9ZVWboOuXql 562@vEwOxOqYJ1p4",
  "WorkflowAdjustViews.swift 137@09X2s4_tx_hn 148@o3aVGDMUlQYj 194@ZnlDQv51Hv_J 199@hUAvmDhNCLha",
];

// Additional matches from all server modules, extensions and wrapped or interpolated text.
const expanded = [
  "TerminalWire.swift 41@GF14btBY15JB",
  "InteractiveTerminalModel.swift 954@v_FQKuxHAa5v 966@V8bHtjF3HITd 969@u_H1fV6OnaHl",
  "InteractiveTerminalView.swift 882@vqC7TRJ0PCUe 1124@6rcydx4WDtfR 1125@TKa7VC-MDdNt 1192@-aBKbi8CSrIn",
  "MacSwitcher.swift 65@NA5c0OHW1bMe 66@KRa1hak2EGBA",
  "acp-check.ts 356@WQ0ipZyx5thw",
  "acp-inspect.ts 115@PrVIAaMv3p5u",
  "agent-detect.ts 303@57kKzbpavpPC 317@HRaFUVrrs3_q 346@2w2OEZ1r2_8C 493@AwaIS7NuI5PB 551@17AX1aZNjFAP 568@Q2NBkRR55WzI 575@utvQXL3gnjS1",
  "agent-handoff.ts 2063@Vo67Z7m8ATSJ",
  "agent-onboard.ts 224@9yvKqyI939Wf 233@M_C9YkFQS0u2",
  "acp-chat.ts 55@8xzc4B7aYxuK",
  "custody.ts 149@zNBHAB5yDUb3 490@VHaFGO4x-9kn",
  "direct-host.ts 808@eh2HMvWSS--O 1240@qtgLR31qhIcz 1352@S3pNE-iLpYAI 1404@9ilUAruZ7SWY 1406@NkO3rwvPsUtS",
  "git-workspace.ts 272@NErH4RyXXtnU",
  "guards.ts 66@fyt9Ax9gjW54 164@bKSD-LNNm3Jx",
  "onepassword.ts 29@w0SEJcVmIQA8 31@89gVpvK6ESgN",
  "secret-answer.ts 18@oG5YYMj7Sygt 56@iFYfiLuTWojU 62@L0v-2Ft3b4-g 72@0p0F8NQ0JiIe 91@NNrZR4TXpz98",
  "ship.ts 155@XWv4CFMw51a6",
  "attest.ts 162@z-l2zpQySDmb",
  "batch-checks.ts 172@7jEVun0Wbe_5",
  "browser-control.ts 615@b6yviMr11AkW",
  "builder.ts 3660@34_FxNQM-EWh 3661@lB0y4Po2fMj0 3689@CIEy-EfY6zON 4876@-gDqCUDSQtEk 5884@1l9_fE0KvwRR",
  "canvas-capture.ts 52@RYdDAhx3kNO0 176@7MGNBrvJYt4d 185@ZSa2XChz-ULH 196@ulZQR2LvgwcF 226@25o-XkIu3BqY 253@to0e8vGbc66I 271@Vjc2qMYWha_x",
  "canvas-reads.ts 863@EBOFQNWvUTHh",
  "chat-actions.ts 791@4SKVI1fK_tf8 1962@mcZwr7Fsbbi1 2003@jjCmZOgkeOKY 2547@xJpTyIRq8zBo 2548@CtS9CbKBhtSW 2862@cQFCod8ufGNa",
  "chat-channel.ts 109@uY5mXED1mOQ8 116@-JsyuqCKnLgv 123@3DecmoBVh7oV 197@FxNf1BI3CHe8 812@PSMDyOxpmjYX 829@nBxX1L_IUClc 834@20he41TYZHm8 836@wsgZodCKrUxE 847@3lu2aJf9vaMK 865@XUWkYHR__mUt 870@_ZCJ06S-Kw5S 876@4YB8oKtKlD5Q 886@nzdsNt2X1Xea 887@bI95R9OYxOj5 897@ICt1hMskX9GW 902@ICt1hMskX9GW 932@Uz6TjCwTZ80S 972@mF1n7ntW2eVU 981@NMeVMIC2UN6y 982@cjPXMrf1IF7e 986@NMeVMIC2UN6y 987@cjPXMrf1IF7e 1006@nS20OKLv4Fkt 1031@YZJ1yaTsIagV 1061@Qm3gI-_4JqSs 1062@sfqoKVcGQI2e 1169@_choelhat1Ws",
  "chat-controls.ts 28@rzSVd-9sv0sA",
  "chat-decide.ts 271@y8yuLNSxT6bi 800@Hk8NZg_r9o43 931@5dyNh8Z5Wovk",
  "chat-delivery.ts 1330@5pY8kRvlZiwk",
  "chat-voice.ts 202@COEFTcMi74Ka",
  "cli-help.ts 95@ITmKJec-iNKU 198@ECw8oKxN-M8A 203@EpclQTSkk-lQ 204@x0nuXuRMr-IZ 206@LeojhMSzAxDA 208@h4vduiUaXxCs 329@KoFc4u1Xbzma",
  "cli.ts 815@ZM66aqPfN_6H 878@6aff77Zj91h2",
  "code-map-cli.ts 26@dOVDC0j7sTwN 27@y5PxvLt7SY9H",
  "availability.ts 184@P3BZaldcZOTM",
  "inventory.ts 175@cSsJyP35RNrc 241@c0gkGtem4jZe 243@twfl4TPqiAoh",
  "commit-extract.ts 64@gJmzDm--B9WV",
  "consent.ts 28@KeOJGfoCyhQo",
  "console-instance.ts 478@HMfmw1Gob6P8",
  "credential-broker.ts 116@sxJFR6JlJMnL",
  "command-vocabulary.ts 80@aOMvnFfoZMll 87@xYZq7iQVc7aK 100@zOkRxXG8FSgu",
  "kit.ts 125@hS2-YpunyPSx",
  "discord-chat.ts 384@gzR_M6V2WkIM",
  "easy-start.ts 172@L5rZGBSrbsgZ 185@5UhHhwYg4pch",
  "egress.ts 265@8uWcsLGybddP 331@dqi4cC0sZykG 342@hZlqjYv5EnQI",
  "engine-sqlite-floor.ts 86@5pwNSFjBgMSE",
  "eval-capture.ts 288@BBluF4oNd302 436@EpltchOaHxoi 443@ZH8h5AEwaUBY",
  "flow-access.ts 6@1gul5G_d-zSu",
  "flow-browser.ts 108@a55VvT6-fYiN",
  "flow-code.ts 118@RywzEMMSqNXy",
  "flow-draft.ts 79@UK4eg3MZahzV 84@YatBXjRmQEk1",
  "flow-gallery.ts 216@kLbXULv5IzAN 221@WTiDjJB3BaEm",
  "flow-scripts.ts 35@vD2iVoDGYyT-",
  "flow-share.ts 387@474mI4TDKiHh",
  "flow-steps.ts 443@XgbNqWgPiY4s",
  "flow-triggers.ts 460@q8z0o94rhHg0",
  "flows.ts 83@BEJhPscsEZmw 1189@R3NeYyoeq2EG 1193@xUwEU2CNp89A",
  "guides.ts 85@NoSvBTJ4swBh 113@ICJNk0JH16BS 320@mZ9evdonrfc5",
  "install-mode.ts 279@4exo6RjusRQa",
  "integrations.ts 244@jT2zoc4IqGor 292@k8h_GPrbK91f 359@kbhiYMjFOuyJ",
  "invoke.ts 1085@9x9oomZLykiN",
  "keymap-global.ts 104@RH6l_NP4rlMa",
  "launch-access.ts 2@Aj-NUTdvCUSJ 6@zyIGUPn4Jziw",
  "lead-cli.ts 122@BBYPVEUBHhbo 208@GdPT5HEkY0S6 213@TtIGmZoBYMNz 362@YRoIuYtkiSv1",
  "live-terminal.ts 649@B88wlDE1VcDz",
  "local-checks.ts 26@RG3NRrXvTM3d",
  "local-owner.ts 439@iPF76H1k5bXf",
  "mcp-connect.ts 94@09J9dOUDQUtw 536@Wy6N3hkCdp7X",
  "mcp-core.ts 110@0yubOgTPSXvu 111@Cla0_TlH_a8h",
  "mcp-person.ts 76@8FIjm-R5lc2D 160@4SDNi0tenPtD",
  "missing-tools.ts 51@Q8E3F9ttvCkO 52@19GOycPVxxRl 68@v3w-kYBHu5nE",
  "model-catalog.ts 387@6DrRNBJWzTGP",
  "model-choices.ts 613@qaUS82b2-DuS 633@l_xY86elGevA",
  "modes.ts 248@uWKZBewWruJ7 250@IYpdqaVeYHEf",
  "oidc.ts 141@HfqyfmMtHF7d",
  "operate-remote-arguments.ts 174@R-vKgAl9lBe8",
  "operate-remote.ts 41@7KKpFL6rN8rB",
  "operate.ts 672@xVXzHaXAF9Af 814@icwGMcvNdlnZ 817@bQvGOaPlpnLU 847@9YVR5TgXMhOy 849@hUUjTM4PuNZ3 861@LE_slYgAfO9M 5599@1k1rphRnyEaR 6001@gM3xstXqbeQX 9620@V4SHun0tsQMG 9764@kdcWCVyKgBWU 9785@yRReX5vQL-Wm 10284@HJeBRrnl-bdo 13963@LtyBe-q7J62R 14025@mv7C8n0HcULK 15112@4PUtaQ6digOc 17037@xAuiPaFRRZKY 17395@CjV3_ROUEw6O 17548@f3lH-vRuAe_k 17557@fcbkbVG04YpG 18506@tFeQ8Ct-Jyjn 18509@c5TLAU55lBaE 18682@GZSS9aX3eBX3 20801@y9kfCUjGJrfs",
  "outbound-privacy.ts 91@37E68xX5a7Oy",
  "passwordless.ts 47@MXcwDO62ZUSn 48@2IHmEyMiRG1q 52@MtKQdiRVZqzb",
  "pi-rpc.ts 416@9SiMcijOTIgs",
  "prepared-evidence.ts 87@eK4BIuibawkv",
  "preflight.ts 81@5CyK9XyxJuMM 107@6GkCkKef3b5R 159@4xyYSjvezM8Q",
  "project-admission.ts 60@BS91KQBmXFFF 63@HjapyJZeXpSN 340@NIfvp7ujcXB7",
  "project-tools.ts 160@W1oRQEXXFNmj 552@qnV1U6lwS6Jo 565@qnV1U6lwS6Jo 593@4zOcrGbzJm6o 1488@FDf8UISmy0rv",
  "provider-auth.ts 76@9115EpvZsC_C 189@CIaGzvE8Vynl",
  "public-access.ts 18@_XOCOF3wJ0n-",
  "public-check.ts 132@esKBgStH8LJ2 138@IT-ufGX-KJhV",
  "pull-request-flow.ts 709@LHdd46EJook0",
  "quick-start.ts 118@FdSEEHALwrJf",
  "release-approval.ts 310@nYGeMKDLIAYZ",
  "release-card.ts 110@-gOhgwK57ym3 125@N6cGo31O01c5 126@8YI3EIgMCrT8 127@X9rdHL9TDSv2 205@-ereWJjl635v",
  "release-cli.ts 37@tmbs__Y4GRpk 43@K6l59hG_LVgG 46@hmvnu7ls7v1h 657@IfgRWUaNd9Fs 659@1ptFFr4QipaE",
  "release-quiet.ts 23@Ych0cGxk6tws",
  "release-start.ts 120@oPSqZg9mTR0m 122@g9FOynRh9p-F",
  "release.ts 691@U7BOMtNP_QBr 1361@pqRKeKN-urLG 1521@uWr6ai5QdvXp 1687@O9b2v9f_3btF 2045@v_YDei---i88 2046@yPt4dsX9bZ5B 2047@NhMtC6oB0L9A 2132@AZm7JO3UZtw_ 2407@MbbznwaEg82K",
  "remote-command.ts 11@Qv_R8H13mjLM",
  "remote-exec.ts 140@5Da74lM6g0sj",
  "result-follow-ups.ts 377@YXYtuvsnzpQM",
  "route-hooks.ts 34@5Xd0jW1P30E7",
  "runner.ts 627@sHPE7Yapfe8C",
  "scope.ts 2270@QcWgtWBmZGm3 2326@4gLZecRerdIA 2339@ll8dVvUK_Nat 2351@5fe0Dxr1yznz 2363@u-6ZYZWSK_Za 2376@b0G2YYy8F2vV",
  "serve.ts 2044@N4cCJIhC9n8R",
  "chat.ts 508@1PmJhtE9qN6Q",
  "flows.ts 842@Cm6gbryn6-_s 897@3q0xPSkSOq5q 1010@BMRVWfKL6y5r 1050@t6Rkw-69FvFA",
  "pages.ts 151@HRE8sSStt4MD 647@eS6bycP5BKzX 785@XjSuviqLMV07 1489@CA2UuLgPvua6 1557@s3NUZpXqeY28",
  "settings-phone.ts 217@8mI0zD8KeFNz 218@o_b2Lr8-h4DS 225@tftF13Kzx42h 235@tftF13Kzx42h 254@gtH6faPghJSF 255@F9UybEgfrPMM",
  "settings.ts 1252@JV4-i_aew9La 2011@9YGDpd5uPzZj",
  "status-worker-child.ts 53@fZ_CZ8LtAIPt",
  "tasks.ts 958@A1nMFgkBnekW 2000@5gQji7wEOYEN 3244@mTjS9Ki54XZw",
  "terminals.ts 100@yMLCdUwIGhti 291@Z0NkT3gm8hPy 488@c7ZE9pclTrcj 561@tAcpLPbKFAvJ 584@gca6AB5lyVmm 777@N2yQ1dOw8-4g 834@N2yQ1dOw8-4g",
  "session-view.ts 388@jDqGFYLFpfwN 399@G0iUCxw8GxGW 404@yA07IFKP1uix 471@WRPL9pkGCsUU 531@-KUtlMCy_FUi",
  "settings-data.ts 218@YNW66Fw8Vz5g",
  "settings-shared.ts 43@eSjL1IQjAEYM",
  "setup-guide.ts 17@kCYl-GNgO-7K",
  "sign-in-page.ts 28@ELIEsi5g7Rmi",
  "skill-local-sync.ts 203@d7L7R4m34FJ3",
  "skill-step-runtime.ts 66@tZFW_3XJbwDi",
  "slack-chat.ts 481@8Vf81jEXaxhs",
  "stop-proof.ts 103@Jl7oh3VmkKKO 220@Zz6BS1ZGncgW 233@_Xdwz4IgYTGM",
  "store.ts 18796@3Hr_TcekmKQo",
  "subagents.ts 266@ZnAuU3hZJxGv 273@g6xgh0dKxQBu",
  "surface.ts 88@Lnob0Yd-QyxA 91@eKiXyo75pKTw 96@hv0dqs6DHW8B 477@mzds77Pbzzcl 536@crNrPaPl-Fe2 605@ImjNcSRAQZx2 608@N4atJYtaVTUn 609@Qj1ktpApcxNX 611@qa00VH9RukuC 612@i_mSu4iqCNDj 613@6IEqzP3p20Ft",
  "task-outcome-cli.ts 56@vaGeXGTvTaXC",
  "telegram-api.ts 217@nahG21tszG0W 220@xYw3w5B4C7QJ",
  "telegram-chat.ts 1482@guGzzm3bo_CC 1488@hyEqWkuoghL7",
  "telegram-status.ts 108@MiOOS-Fo2-_K 110@Bag0PBQ63I76 111@HkXp9aRbJ2Q3 112@8-ZW3EqPNRLg 113@DSfJP9BATXH9 114@LJuZeHojDnpm 115@oP9ZhqNa0t08 117@D92iSFoKfYjk 118@-GRBaGqye1fD 120@YvVxRk7Dmqxr 121@tYGmUPycRql0 122@Zy3LaC6udsLR 123@iuyNsuIsPiil 147@rUj1obxkn4Xz 231@7uoM1xccUZaA 264@9ERexVlhGXX8 269@c-Im3U8jGhH-",
  "tokens-cli.ts 51@0Firh3oldCEr",
  "tool-secret-store.ts 62@-54pS7sD6Qob 63@GnHFkhnP4eOg 64@2G3AcsU8k4X1 67@gfMGbaA7vLBl 81@H2EoZTvH5B8j 162@7rrp3DQPmdQd 173@P5Man3xAXkL3 179@H-1iCZ1EAbg4 181@iu_mo3Nm2I8S",
  "toolroll-update-cli.ts 34@G2e3fL6szBXM 220@hBDbRHAlGNWq",
  "toolroll-update.ts 1296@jyJA1GOGrkL_ 3263@u8Whg94yZkjy",
  "trust-repair.ts 141@DMVXgT7hqZPo",
  "tui-launch.ts 242@9OKSfmA8LRuy 253@yWRSYiOhDcS6 262@fjyunOIqqOAj",
  "turbo-guardrails.ts 28@zgbtJILSLiik",
  "unreachable.ts 6@g6u4APKJofu8 8@3xtOKDAJOOAZ",
  "update-gate.ts 5@bNh-W9HchTuA",
  "update-primitives.ts 108@BhtDGzX66Tp1 110@ruTUQyTdv-CE",
  "web-research.ts 142@Wbr7REFA39rZ 158@4GOH_46CMpRs 286@rbZnl_0Scgnv 1248@zrHk0ceEXfL6 1249@0jNjBtYRlHAU",
  "welcome-facts.ts 197@MbukoIM1JCK5",
  "workflow-blocks.ts 49@PdeR01TVGhCL",
  "WorkflowEdit.swift 204@RPTqk0e5N3p3",
  "LeadInformationView.swift 152@ezklfq3H6qbN",
];

test("phone actions and refusals add no directions to another computer", () => {
  const pins = (rows: string[]) => rows.flatMap(row => row.split(" ").slice(1));
  expect(pins(remaining).length).toBeLessThanOrEqual(388);
  expect(pins(expanded).length).toBeLessThanOrEqual(373);
  const allowed = pins([...physical, ...remaining, ...expanded]);
  for (const words of ["Answer on\nyour Mac", '"Answer on " +\n"your Mac"', "on \\(mac)", "in the console",
    "on the web", "on your laptop", "on macOS", "on  this computer", "on your\\\nMac"]) {
    expect(directions(words).size, words).toBe(1);
  }
  const added: string[] = [];
  for (const { file, line, words, key } of inventory()) {
    const index = allowed.findIndex(pin => pin.endsWith("@" + key));
    if (index < 0) added.push(`${file}:${line} ${words}`);
    else allowed.splice(index, 1);
  }
  expect(added).toEqual([]);
  expect(allowed, "Remove retired handoffs").toEqual([]);
});
