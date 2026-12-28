/**
 * Inline SVG icons and HTML mockups for the landing page. Everything here is static markup coloured
 * by classes in landing-styles.ts (never `style` attributes, which the page's policy refuses), so
 * the illustrations follow light and dark mode with the rest of the page. Mockups show real tool
 * names and flows from this repository; they carry no figures, because none would be real.
 */

const icon = (paths: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const ICONS = {
  api: icon('<path d="m7 7-5 5 5 5M17 7l5 5-5 5M14 4l-4 16"/>'),
  plug: icon('<path d="M9 2v6M15 2v6"/><path d="M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v5"/>'),
  shield: icon('<path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/>'),
  lock: icon('<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>'),
  book: icon('<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/><path d="M9 7h6"/>'),
  chart: icon('<path d="M4 20V4"/><path d="M4 20h16"/><path d="m7 15 4-4 3 3 5-6"/>'),
  robot: icon(
    '<rect x="5" y="8" width="14" height="11" rx="2"/><path d="M12 4v4"/><circle cx="9.5" cy="13" r="1"/><circle cx="14.5" cy="13" r="1"/><path d="M2 13v2M22 13v2"/>',
  ),
  arrow: icon('<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>'),
  github: icon(
    '<path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21"/>',
  ),
  console: icon('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M9 20V9"/>'),
  hand: icon(
    '<path d="M12 9V4.5a1.5 1.5 0 0 1 3 0V10"/><path d="M15 9.5a1.5 1.5 0 0 1 3 0V14a7 7 0 0 1-7 7 6 6 0 0 1-5-2.7L3.5 14a1.5 1.5 0 0 1 2.5-1.7L8 15V6.5a1.5 1.5 0 0 1 3 0V10"/>',
  ),
  check: icon('<path d="m5 12 5 5 9-10"/>'),
} as const;

/** The AgentKit logo as a symbol, defined once per page and drawn with BRAND_MARK. */
export const BRAND_SPRITE = `<svg class="sprite" width="0" height="0" aria-hidden="true" focusable="false"><symbol id="ak-icon" viewBox="153 217 717 590"><path d="M215 805C198 810 180 804 167 790C160 782 155 774 154 763C152 753 154 743 161 728C164 720 179 686 194 652C209 617 233 562 248 530C280 456 280 456 290 446C304 431 320 425 344 426C359 427 367 429 378 436C394 446 396 449 434 536C447 565 458 590 458 590C460 592 481 575 505 554L518 542L519 506C519 484 520 467 521 464C525 449 534 437 547 431C554 427 556 427 568 426C584 425 593 428 604 436C611 441 612 441 614 439C615 438 630 421 648 400C666 380 691 351 705 336L730 308L727 306C713 293 703 284 701 280C699 276 700 270 703 266C706 263 706 262 749 249C768 243 785 238 786 237C806 230 851 217 854 217C862 217 870 225 870 234C870 236 866 255 862 278C858 300 853 326 851 336C849 346 846 361 845 370C842 387 840 391 834 394C826 399 822 397 805 381C798 375 792 369 791 369C790 369 770 392 752 412C748 416 738 427 729 436C721 446 703 466 689 481C675 497 661 512 657 516C654 520 651 523 651 523C652 524 670 505 711 463C725 448 739 434 742 433C760 421 787 422 803 434C821 447 827 476 816 497C812 506 804 514 764 555C742 578 723 598 723 598C723 599 746 630 794 692C807 709 819 725 820 728C826 741 828 758 825 770C822 778 815 789 809 794C787 812 759 810 738 790C734 785 722 770 711 756C701 742 689 727 685 723C682 718 672 705 663 693C654 682 647 672 646 672C645 672 640 677 634 683L623 694L623 726C622 750 622 760 620 766C614 792 587 811 562 806C546 803 530 792 525 781C524 778 522 776 522 776C522 776 520 779 518 782C515 788 505 798 499 801C493 804 481 807 475 807C469 807 458 804 450 800C442 796 432 787 427 779C423 772 404 728 404 726C404 724 402 724 387 726C379 728 360 728 323 729L270 729L261 752C250 777 245 786 237 794C230 800 224 803 215 805ZM190 784C200 789 213 788 223 780C229 775 234 767 246 738L258 710L287 710C321 710 370 709 388 706C396 705 404 704 408 704L414 703L422 722C440 764 442 768 450 776C458 784 464 787 475 787C491 787 502 778 505 762C507 754 505 745 498 730C494 720 472 672 469 665C469 664 474 660 480 656C493 649 510 637 524 625C544 608 615 535 661 484C669 475 692 450 711 428C731 406 754 381 762 372C770 363 780 352 783 349L790 342L795 346C798 349 806 356 812 362C822 371 824 372 825 371C825 369 848 250 850 241C850 237 850 237 848 238C846 238 832 243 815 248C799 253 772 262 756 267C739 272 726 277 725 277C724 278 730 283 737 289C744 296 751 302 753 304L756 308L749 316C742 323 729 338 688 383C680 393 664 410 654 422C644 433 632 446 629 450C591 493 543 545 526 560C471 611 433 634 391 644C373 648 339 650 289 649C288 649 287 648 287 647C287 644 337 524 338 524C339 524 342 532 346 541C351 551 358 568 364 580C369 592 376 606 378 613C381 619 384 625 384 626C386 627 410 619 425 611C438 605 441 603 441 601C441 600 434 584 427 567C419 549 408 524 402 511C384 471 381 465 375 459C358 440 325 439 305 456C298 463 296 467 286 490C281 501 271 524 263 542C255 559 246 580 243 587C234 607 220 640 208 667C202 680 196 694 194 697C193 701 189 709 186 716C174 743 172 747 173 756C173 769 178 779 190 784ZM556 785C562 787 574 787 580 786C587 783 595 776 599 769L602 762L604 687L620 670C628 662 638 651 641 648L647 642L663 663C672 674 682 688 686 692C693 701 699 709 725 743C753 780 761 787 776 787C794 787 809 771 807 753C806 740 806 740 767 689C760 680 748 664 740 653C731 642 718 625 710 615L696 596L731 561C778 514 796 494 799 488C802 482 804 471 802 465C801 463 799 458 797 455C791 445 776 440 763 444C751 448 752 447 688 514C675 527 639 564 617 586L603 600L604 573L582 596C570 608 554 624 548 629L536 640L537 762L540 768C543 776 550 783 556 785ZM537 497C537 511 537 523 538 523C538 523 545 515 553 506C562 497 573 483 580 477C586 470 592 462 594 460L598 456L593 452C587 447 580 445 570 445C560 445 554 447 547 454C539 462 538 468 537 497ZM315 627L314 630L338 630C352 630 363 629 364 629C365 627 340 572 339 572C338 572 321 611 315 627ZM510 709C513 716 516 721 516 721C517 721 517 706 517 688V655L511 659C508 662 502 665 499 667C496 669 494 671 494 671C494 672 496 678 499 685C502 692 507 703 510 709Z" fill="#437BA4"/><path d="M190 784C178 779 173 769 173 756C172 747 174 743 186 716C189 709 193 701 194 697C196 694 202 680 208 667C220 640 234 607 243 587C246 580 255 559 263 542C271 524 281 501 286 490C296 467 298 463 305 456C325 439 358 440 375 459C381 465 384 471 402 511C408 524 419 549 427 567C434 584 441 600 441 601C441 603 438 605 425 611C410 619 386 627 384 626C384 625 381 619 378 613C376 606 369 592 364 580C358 568 351 551 346 541C342 532 339 524 338 524C337 524 287 644 287 647C287 648 288 649 289 649C339 650 373 648 391 644C433 634 471 611 526 560C543 545 591 493 629 450C631 448 634 444 638 440C624 455 624 456 623 462C622 466 621 471 621 474C619 482 616 510 616 521C616 526 616 531 617 531C618 531 635 512 654 491C609 542 543 609 524 625C510 637 493 649 480 656C474 660 469 664 469 665C472 672 494 720 498 730C505 745 507 754 505 762C502 778 491 787 475 787C464 787 458 784 450 776C442 768 440 764 422 722L414 703L408 704C404 704 396 705 388 706C370 709 321 710 287 710L258 710L246 738C234 767 229 775 223 780C213 788 200 789 190 784ZM556 785C550 783 543 776 540 768L537 762L536 640L548 629C554 624 570 608 582 596L604 573L603 600L617 586C639 564 675 527 688 514C752 447 751 448 763 444C776 440 791 445 797 455C799 458 801 463 802 465C804 471 802 482 799 488C796 494 778 514 731 561L696 596L710 615C718 625 731 642 740 653C748 664 760 680 767 689C806 740 806 740 807 753C809 771 794 787 776 787C761 787 753 780 725 743C699 709 693 701 686 692C682 688 672 674 663 663L647 642L641 648C638 651 628 662 620 670L604 687L602 762L599 769C595 776 587 783 580 786C574 787 562 787 556 785ZM537 497C538 468 539 462 547 454C554 447 560 445 570 445C580 445 587 447 593 452L598 456L594 460C592 462 586 470 580 477C573 483 562 497 553 506C545 515 538 523 538 523C537 523 537 511 537 497ZM675 468C685 457 702 438 716 422C728 409 742 394 752 383C741 395 725 412 711 428C699 442 686 456 675 468Z" fill="#7CB9EA"/><path d="M675 468C669 475 664 481 661 484C659 487 656 489 654 491C635 512 618 531 617 531C616 531 616 526 616 521C616 510 619 482 621 474C621 471 622 466 623 462C624 456 624 455 638 440L638 440C643 434 649 428 654 422C664 410 680 393 688 383C729 338 742 323 749 316L756 308L753 304C751 302 744 296 737 289C730 283 724 278 725 277C726 277 739 272 756 267C772 262 799 253 815 248C832 243 846 238 848 238C850 237 850 237 850 241C848 250 825 369 825 371C824 372 822 371 812 362C806 356 798 349 795 346L790 342L783 349C780 352 770 363 762 372C760 375 756 378 752 383L752 383C742 394 728 409 716 422C702 438 685 457 675 468V468Z" fill="#AAD6EC"/></symbol></svg>`;

/** The AgentKit logo mark. */
export const BRAND_MARK =
  '<svg class="brand-mark" viewBox="153 217 717 590" aria-hidden="true" focusable="false"><use href="#ak-icon"/></svg>';

/** The agent panel: an agent finds a tool through the gateway and meets an approval gate. */
export function chatMockup(mcpHost: string, lang: 'en' | 'vi' = 'en'): string {
  const vi = lang === 'vi';
  return `<figure class="chat" role="img" aria-label="${vi ? 'Minh họa agent tìm công cụ qua AgentKit MCP và chờ bạn duyệt yêu cầu triển khai' : 'Illustration: an agent searches tools through AgentKit MCP, and a deploy call waits for approval'}">
<div class="chat-hd"><span class="chat-dot" aria-hidden="true"></span>agentkit · ${mcpHost}<span class="chat-tag">${vi ? 'Phiên agent' : 'agent session'}</span></div>
<div class="msg"><span class="who">${vi ? 'Bạn' : 'You'}</span><div><p>${vi ? 'Tìm công cụ triển khai và đưa bản dựng lên staging.' : 'Find our deploy tool and ship the staging build.'}</p></div></div>
<div class="msg agent"><span class="who">Agent</span><div><p><b>mcp_search_tools</b><span class="ok">✓</span>${vi ? 'tìm “deploy staging”' : 'query "deploy staging"'}</p><span class="chip"><em>${vi ? 'đã tìm thấy' : 'found'}</em> deploy</span></div></div>
<div class="msg agent"><span class="who">Agent</span><div><p><b>mcp_call_tool</b> deploy { "env": "staging" }</p><span class="chip"><em>${vi ? 'đã kiểm tra' : 'checked'}</em> ${vi ? 'đích của token' : 'token audience'}</span><span class="chip"><em>${vi ? 'đã kiểm tra' : 'checked'}</em> ${vi ? 'phạm vi quyền' : 'scope'}</span><span class="chip chip-warn"><em>${vi ? 'tạm giữ' : 'held'}</em> ${vi ? 'chờ duyệt' : 'needs approval'}</span></div></div>
<div class="msg gate"><span class="who">${vi ? 'Cổng MCP' : 'Gateway'}</span><div><p><b>approval_required</b> ${vi ? 'Công cụ này cần bạn duyệt trước khi chạy. Mở liên kết và duyệt một lần để tiếp tục lượt gọi này.' : 'This tool waits for approval before it runs. Open the approval page from the link, decide once, and the call goes through.'}</p></div></div>
</figure>`;
}

/** Console mockup: the approvals queue and connection health, with no invented figures. */
export function consoleMockup(gatewayHost: string, lang: 'en' | 'vi' = 'en'): string {
  const vi = lang === 'vi';
  return `<div class="window" role="img" aria-label="${vi ? 'Minh họa bảng điều khiển với các yêu cầu chờ duyệt và trạng thái kết nối máy chủ' : 'Illustration of the web console: an approvals queue and upstream connection health'}">
<div class="window-bar"><span class="dots"><i></i><i></i><i></i></span><span class="title">${gatewayHost}/console</span></div>
<div class="console">
<div class="console-nav" aria-hidden="true"><span>${vi ? 'Tổng quan' : 'Overview'}</span><span>${vi ? 'Kết nối' : 'Connections'}</span><span class="on">${vi ? 'Phê duyệt' : 'Approvals'}</span><span>${vi ? 'Nhật ký' : 'Audit'}</span><span>${vi ? 'Truy vết' : 'Traces'}</span><span>${vi ? 'Trạng thái' : 'Health'}</span></div>
<div class="console-main">
<h4>${vi ? 'Phê duyệt và kiểm tra công cụ' : 'Approvals and tool reviews'}</h4>
<div class="rows">
<div class="row"><span class="name">deploy<small>${vi ? 'đang chờ · xử lý trên trang phê duyệt' : 'held call · decided on the approval page'}</small></span><span class="mini-btns"><span class="yes">${vi ? 'Mở trang duyệt' : 'Open approval page'}</span></span></div>
<div class="row"><span class="name">create_issue<small>${vi ? 'định nghĩa đã đổi · đang cách ly' : 'changed definition · quarantined'}</small></span><span class="mini-btns"><span>${vi ? 'Xem lại' : 'Review'}</span><span class="yes">${vi ? 'Duyệt mã nhận dạng' : 'Approve fingerprint'}</span></span></div>
</div>
<h4>${vi ? 'Kết nối' : 'Connections'}</h4>
<div class="rows">
<div class="row"><span class="name">issue-tracker<small>${vi ? 'OAuth · hiển thị kết hợp' : 'OAuth · hybrid profile'}</small></span><span class="pill pill-ok">${vi ? 'ổn định' : 'healthy'}</span></div>
<div class="row"><span class="name">docs-search<small>${vi ? 'Khóa API · theo nhu cầu' : 'API key · on demand'}</small></span><span class="pill pill-ok">${vi ? 'ổn định' : 'healthy'}</span></div>
<div class="row"><span class="name">deploy-bot<small>${vi ? 'OAuth · cần đăng nhập' : 'OAuth · sign-in needed'}</small></span><span class="pill pill-warn">${vi ? 'cần xử lý' : 'action needed'}</span></div>
</div>
</div>
</div>
</div>
<p class="caption">${vi ? 'Hình minh họa dùng tên kết nối giả định.' : 'Illustration. Connection names are examples.'}</p>`;
}
