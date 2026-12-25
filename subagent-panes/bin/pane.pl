#!/usr/bin/perl
# Pane view for one subagent: follows LOG in a scrolling area and keeps an
# input line at the bottom; a line you enter is appended to INBOX.
# Requiring this file only defines its functions (scripts/pane-unit.pl does).
use strict;
use warnings;
use Encode qw(decode encode);
use File::Copy ();
use MIME::Base64 ();

# The files, and the terminal. $H: rows of the scrolling area.
my $log;
our $inbox;
my $tty = 0;
my ($R, $resized) = (24, 1);
our ($C, $tiny, $H) = (80, 0, 20);

# The status row: first seen, finished at, tokens, last drawn second, last status text.
my ($t0, $tend, $tok, $tick, $last) = (undef, undef, 0, 0, '');
our $untimed = 0;      # no true time to show: the pane was made late
our $state = 'live';   # live | done | gone

# For the status reports: the log's first line (the task), the subagent's name, and the last report and its state.
our ($task, $who) = (undef, '');
my ($reported, $as) = ('', '');
# The mod's finishing lines, and the state each one reports.
my %ends = ("\xe2\x9c\x93 completed" => 'done', "\xe2\x9c\x97 failed" => 'error', "\xe2\x9c\x93 stopped" => 'idle', "\xe2\x9c\x93 idle" => 'idle', "\xe2\x9c\x93 ended" => 'idle');

# The scrolling area: rows used, lines shown, and whether the last one was a tool result.
my $used = 0;
our ($n, $res) = (0, 0);
# The log as read: the open file, an unfinished line, and the saved lines.
my ($fh, $part) = (undef, '');
our @seen;
# The last line's group id and rows, and the rows shown under each one-row group line still on screen.
my ($lastg, $lastneed) = (undef, 0);
my %below;

# The input line: what is typed, a typed message not yet in the log, what it says when empty, and as last drawn.
our $buf = '';
my ($sending, $ask, $lastin) = (undef, '', '');
# The footer under the input line (directory, branch, changes), and its rows once there is one: itself, and a rule above it where the pane has the height.
our ($where, $foot) = ('', 0);

# Images pasted with Ctrl+V and not sent yet, by number (each a file beside the inbox), how many were pasted, and a word about the last paste.
our %img;
our $imgn = 0;
my $hint = '';
# Thumbnails under a sent line that names images (see graphics). %thumb: each image's PNG (base64), width and height, or 0; @made: the files made for it.
my $gfx = 0;
my (%thumb, @made);
# The marks that number a placeholder's row (kitty's rowcolumn-diacritics, the first of them).
my @dia = (0x305, 0x30d, 0x30e, 0x310, 0x312, 0x33d, 0x33e, 0x33f, 0x346, 0x34a, 0x34b, 0x34c);

# ---- terminal ----

# What is drawn is gathered and written once a pass, as one synchronized update: the terminal never shows a row half drawn.
my $pending = '';

sub out { $pending .= $_[0] }

sub flush {
  return if $pending eq '';
  print $tiny ? $pending : "\e[?2026h$pending\e[?2026l";
  $pending = '';
}

sub leave {
  unlink values %img, @made;
  out("\e_Ga=d,d=A,q=2\e\\") if $gfx;
  flush();
  print "\e[r\e[$R;1H\e[2K";
  system('stty', 'sane') if $tty;
  exit 0;
}

sub size {
  my $s = `stty size 2>/dev/null`;
  ($R, $C) = ($1, $2) if $s =~ /(\d+)\s+(\d+)/;
  $tiny = $R < 6 ? 1 : 0;
  $R = 6 if $R < 6;
  $C = 20 if $C < 20;
  $foot = ($tiny or $where eq '') ? 0 : $R >= 9 ? 2 : 1;
  $H = $R - 2 - ($tiny ? 0 : 1) - $foot;
}

# Clears the pane and draws everything again, from the saved lines.
sub frame {
  size();
  my $drop_images = $gfx ? "\e_Ga=d,d=A,q=2\e\\" : '';
  my $scroll_area = $tiny ? '' : "\e[1;" . $H . "r";
  out($drop_images . "\e[r\e[H\e[2J\e[3J" . $scroll_area);
  ($used, $n, $res) = (0, 0, 0);
  ($last, $lastg, $lastin) = ('', undef, '');
  %below = ();
  replay($_) for @seen;
  input();
}

# ---- text ----

sub dur {
  my $s = int($_[0]);
  return "${s}s" if $s < 60;
  return sprintf('%dm %02ds', $s / 60, $s % 60) if $s < 3600;
  sprintf('%dh %02dm', $s / 3600, ($s % 3600) / 60);
}

sub tokfmt {
  my $count = $_[0];
  return sprintf('%.1fM', $count / 1e6) if $count >= 1e6;
  return sprintf('%.1fk', $count / 1000) if $count >= 1000;
  $count;
}

# The code points that take two columns: wide East Asian characters and emoji.
my @wide = (
  [0x1100, 0x115f], [0x2e80, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
);

# A line's width in terminal columns: wide characters count 2, combining marks 0.
sub cols {
  my $w = 0;
  for my $c (map { ord } split //, $_[0]) {
    my $combining = ($c >= 0x300 && $c <= 0x36f) || $c == 0x200b;
    next if $combining;
    my $is_wide = grep { $c >= $_->[0] && $c <= $_->[1] } @wide;
    $w += $is_wide ? 2 : 1;
  }
  $w;
}

# UTF-8 bytes without the C1 control characters; bytes that are not UTF-8 go too.
sub strip_c1 {
  my ($bytes) = @_;
  my $u = decode('UTF-8', $bytes, sub { '' });
  $u =~ s/[\x{80}-\x{9f}]//g;
  encode('UTF-8', $u);
}

# A line without escape sequences and control characters (tabs stay). The mod strips these already; a second
# guard before paint adds its own colours.
sub clean {
  my ($l) = @_;
  $l =~ s/\e[\]P_^X][^\a\e\n]*(?:\a|\e\\)?//g;
  $l =~ s/\e\[[0-?]*[ -\/]*[@-~]?//g;
  $l =~ s/\e[ -\/]*[0-~]?//g;
  $l = strip_c1($l);
  $l =~ s/[\x00-\x08\x0b-\x1f\x7f]//g;
  $l;
}

# ---- status reports ----

# A report's text as its key takes it: one line without control characters, at most $max bytes of whole characters, in base64.
sub report_text {
  my ($text, $max) = @_;
  (my $line = clean($text)) =~ tr/\t\n/  /;
  my $u = substr(decode('UTF-8', $line), 0, $max);
  chop $u while length(encode('UTF-8', $u)) > $max;
  MIME::Base64::encode_base64(encode('UTF-8', $u), '');
}

# Tells the terminal what the subagent is doing (OSC 7501, the program status protocol). Terminals that do not know it ignore it.
sub report {
  my ($status) = @_;
  my $title = report_text($who, 180);
  my $pairs = "state=$status:app=subagent-panes" . ($title ne '' ? ":title=$title" : '') . ':msg=' . report_text($task // '', 600);
  my $seq = "\e]7501;$pairs\e\\";
  return if $seq eq $reported;
  ($reported, $as) = ($seq, $status);
  out($seq);
}

# A new line of the log: the first names the task and starts the work, a finishing line ends it. Only new lines
# come here, so a redraw reports nothing, and nor does a report's own text once the work has ended.
sub heed {
  my ($l) = @_;
  if (!defined $task) {
    $task = $l;
    report('working');
  }
  elsif ($as eq 'working' and $ends{$l}) { report($ends{$l}) }
}

# ---- status row ----

# The row above the rule: how long the subagent has run and its tokens; dim once it has finished.
sub status {
  return if $tiny or !defined $t0;
  my $over = $state ne 'live';
  my $end = defined $tend ? $tend : time;
  my $text = decode('UTF-8', status_text($over, dur($end - $t0)), Encode::FB_DEFAULT);
  $text = substr($text, 0, $C - 1) . "\x{2026}" if length($text) > $C;
  my $short = length($text) < $C;
  $text = encode('UTF-8', $text);
  $tick = int(time);
  return if $text eq $last and $over;
  $last = $text;
  my $row = $R - 2 - $foot;
  my $colour = $over ? '2' : '33';
  out("\e7\e[" . $row . ";1H\e[" . $colour . "m$text\e[0m" . ($short ? "\e[K" : '') . "\e8");
}

sub status_text {
  my ($over, $time) = @_;
  if ($over) {
    my @said = $untimed ? () : (($state eq 'done' ? 'Done in ' : 'Stopped after ') . $time);
    push @said, tokfmt($tok) . ' tokens' if $tok;
    return join(" \xc2\xb7 ", @said);
  }
  my @said = $untimed ? () : ($time);
  push @said, "\xe2\x86\x93 " . tokfmt($tok) . ' tokens' if $tok;
  "\xe2\x9c\xbb Working\xe2\x80\xa6" . (@said ? ' (' . join(" \xc2\xb7 ", @said) . ')' : '');
}

# ---- footer and input ----

# The footer, in a statusline's colours: the directory cyan, the branch sign pink and its name green, changes yellow,
# commits ahead green and behind red, indented to the input's text. Too wide for the pane, the directory loses its start; the branch is cut last.
sub foot {
  my $u = decode('UTF-8', $where, Encode::FB_DEFAULT);
  my $max = $C - 3;
  my ($dir, $git) = $u =~ /^(.*?)\s*(\x{2387} .*)$/s ? ($1, $2) : ($u, '');
  ($dir, $git) = fit_footer($dir, $git, $max);
  my $shown_dir = $dir ne '' ? "\e[36m" . encode('UTF-8', $dir) . "\e[0m" : '';
  join('  ', grep { $_ ne '' } $shown_dir, paint_git($git));
}

# The directory and the git part, cut to $max columns between them.
sub fit_footer {
  my ($dir, $git, $max) = @_;
  if (cols($git) > $max) {
    $dir = '';
    chop $git while $git ne '' and cols($git) > $max - 1;
    $git .= "\x{2026}";
  }
  my $room = $max - cols($git) - ($git ne '' ? 2 : 0);
  if (cols($dir) > $room) {
    if ($room < 4) { $dir = '' }
    else {
      substr($dir, 0, 1, '') while cols($dir) > $room - 1;
      $dir = "\x{2026}$dir";
    }
  }
  ($dir, $git);
}

# The git part's words, each in its colour.
sub paint_git {
  my ($git) = @_;
  my ($i, @g) = (0);
  for my $t (split / /, $git) {
    my $c = $i == 0 ? '95' : $i == 1 ? '32' : $t =~ /^\x{b1}/ ? '33' : $t =~ /^\x{2191}/ ? '32' : $t =~ /^\x{2193}/ ? '31' : '2';
    my $p = "\e[" . $c . "m" . encode('UTF-8', $t) . "\e[0m";
    # The sign sits against the branch name, as in Claude Code's statusline.
    if ($i == 1) { $g[0] .= $p }
    else { push @g, $p }
    $i++;
  }
  join(' ', @g);
}

sub input {
  return if $tiny;
  status();
  my $ir = $R - $foot;
  my $ft = $foot ? foot() : '';
  my $rule = "\e[2m" . ("\xe2\x94\x80" x $C) . "\e[0m";
  my $line = input_line($ir);
  # Drawn again only when it has changed.
  return if $lastin eq $rule . $line . $ft;
  $lastin = $rule . $line . $ft;
  my $second_rule = $foot == 2 ? "\e[" . ($R - 1) . ";1H$rule" : '';
  my $footer = $foot ? "\e[$R;1H\e[2K  $ft" : '';
  out("\e[" . ($ir - 1) . ";1H$rule" . $second_rule . $footer . "\e[$ir;1H\e[2K$line");
}

# The input row's text, on row $ir: a note once finished, a prompt while empty, else what is typed (its end).
sub input_line {
  my ($ir) = @_;
  if ($state ne 'live') {
    my $why = $state eq 'done' ? 'finished' : 'session ended';
    return "\e[2m" . $why . " \xc2\xb7 close this pane when you have read it\e[0m";
  }
  if ($buf eq '') {
    my $prompt = $hint ne '' ? $hint : $sending ? "sending\xe2\x80\xa6" : $ask;
    return "\e[36m\xe2\x80\xba\e[0m \e[2m" . $prompt . "\e[0m\e[" . $ir . ";3H";
  }
  my $t = decode('UTF-8', $buf, Encode::FB_DEFAULT);
  $t = substr($t, -($C - 3)) if length($t) > $C - 3;
  "\e[36m\xe2\x80\xba\e[0m " . encode('UTF-8', $t);
}

# ---- log lines ----

# A group line: dim, with a failure count in red.
sub gpaint {
  my ($l) = @_;
  $res = 0;
  return "\e[2m$1\e[0m\e[31m$2\e[0m" if $l =~ /^(.*?)( \xc2\xb7 \d+ failed)$/;
  return "\e[33m$l\e[0m" if $l eq '  (queued)';
  "\e[2m$l\e[0m";
}

# A plain line in its colour. The first two are the header; a finishing line ends the live state.
sub paint {
  my ($l) = @_;
  $n++;
  return "\e[1m$l\e[0m" if $n == 1;
  return "\e[2m$l\e[0m" if $n == 2;
  if ($l =~ /^\xe2\x94\x83(?: |$)/) {
    $res = 0;
    return "\e[2m$l\e[0m";
  }
  my $was = $res;
  $res = 0;
  if ($l =~ /^\xe2\x8f\xba ([\w-]+)(\(.*|)$/) { return "\e[32m\xe2\x8f\xba\e[0m \e[1m$1\e[0m$2" }
  return "\e[97m\xe2\x8f\xba\e[0m " . substr($l, 4) if $l =~ /^\xe2\x8f\xba /;
  if ($l =~ /^  \xe2\x8e\xbf  (?:[\w-]+(?:\(.*?\))?: )?Error/) {
    $res = 1;
    return "\e[31m$l\e[0m";
  }
  if ($l =~ /^  \xe2\x8e\xbf/) {
    $res = 1;
    return "\e[2m$l\e[0m";
  }
  if ($was and $l =~ /^     \S/) {
    $res = 1;
    return "\e[2m$l\e[0m";
  }
  if ($l =~ /^\xe2\x9c\x93/) {
    $state = 'done';
    return "\e[32m$l\e[0m";
  }
  if ($l =~ /^\xe2\x9c\x97/) {
    $state = 'done';
    return "\e[31m$l\e[0m";
  }
  return "\e[36m$l\e[0m" if $l =~ /^> /;
  return "\e[2m$l\e[0m" if $l =~ /^\s+\(/;
  return $l;
}

# Writes one line under the last: plain, or a group line when $gid is given.
sub show {
  my ($l, $gid, $raw) = @_;   # $raw: what to write for the line, as it is (a thumbnail's row)
  $l = clean($l);
  my $w = cols(decode('UTF-8', $l, Encode::FB_DEFAULT));
  my $need = $w ? int(($w - 1) / $C) + 1 : 1;
  $sending = 0 if $l =~ /^> /;
  my $out = defined $raw ? $raw : defined $gid ? gpaint($l) : paint($l);
  ($lastg, $lastneed) = ($gid, $need);
  count_below($gid, $need);
  if ($tiny) {
    out("$out\n");
    return;
  }
  # Below the last line while there is room; a line too long for what is left scrolls the area as it wraps.
  if ($used < $H) {
    out("\e[" . ($used + 1) . ";1H$out");
    $used += $need;
    $used = $H if $used > $H;
  }
  else { out("\e[" . $H . ";1H\n$out") }
}

# A line of $need rows has pushed every group line up by that much; one out of the area is forgotten.
sub count_below {
  my ($gid, $need) = @_;
  for (keys %below) {
    $below{$_} += $need;
    delete $below{$_} if $below{$_} >= $H;
  }
  return unless defined $gid;
  if ($need == 1) { $below{$gid} = 0 }
  else { delete $below{$gid} }
}

# The task block's lines: each wrapped at the pane width behind a bar, the block cut to 8 display rows.
sub wrap {
  my ($t, $w) = @_;
  my ($cur, $cw, @rows) = ('', 0);
  for my $ch (split //, decode('UTF-8', $t, Encode::FB_DEFAULT)) {
    my $x = cols($ch);
    if ($cw + $x > $w and $cw > 0) {
      push @rows, $cur;
      ($cur, $cw) = ('', 0);
    }
    $cur .= $ch;
    $cw += $x;
  }
  push @rows, $cur;
  map { encode('UTF-8', $_) } @rows;
}

sub block {
  my $w = $C - 2;
  my @rows;
  for my $l (@_) {
    $l = clean($l);   # in place: a saved block is kept cleaned once it has been drawn again
    (my $t = $l) =~ s/^\xe2\x94\x83 ?//;
    push @rows, map { "\xe2\x94\x83 $_" } wrap($t, $w);
  }
  splice(@rows, 7, @rows - 7, "\xe2\x94\x83 \xe2\x80\xa6 +" . (@rows - 7) . " lines") if @rows > 8;
  show($_) for @rows;
}

# A saved entry: a task block, a group line (marker, id, space, text) or a plain line.
sub replay {
  my ($e) = @_;
  if (ref $e) { block(@$e) }
  elsif ($e =~ /^\x01(\S+) (.*)$/s) { show($2, $1) }
  else { show_line($e) }
}

# A plain line, with the thumbnails of a sent one.
sub show_line {
  my ($l) = @_;
  show($l);
  thumbs($l) if $l =~ /^> /;
}

sub remember {
  my ($entry) = @_;
  push @seen, $entry;
  shift @seen if @seen > 2000;
}

# A group line: replaces the last line with its id, in place when that is the last one shown.
sub group {
  my ($id, $text) = @_;
  my $entry = "\x01$id $text";
  my ($i) = grep { index($seen[$_], "\x01$id ") == 0 } reverse 0 .. $#seen;
  if (!defined $i) {
    remember($entry);
    replay($entry);
    return;
  }
  $seen[$i] = $entry;
  return if $tiny;
  my $is_last_shown = ($i == $#seen and defined $lastg and $lastg eq $id and $lastneed >= 1 and $lastneed <= $used);
  return redraw_last($id, $text) if $is_last_shown;
  return overwrite_row($id, $text) if fits_in_place($id, $text);
  frame();
}

# Its rows (more than one when it wraps) are the last ones used: erased and written again, the rest untouched.
sub redraw_last {
  my ($id, $text) = @_;
  my $keep = $n;
  out("\e[" . ($used - $_) . ";1H\e[2K") for 0 .. $lastneed - 1;
  $used -= $lastneed;
  $below{$_} -= $lastneed for keys %below;
  show($text, $id);
  $n = $keep;
}

# Further up but still on screen, one row before and after (a typed message's line under it).
sub fits_in_place {
  my ($id, $text) = @_;
  defined $below{$id} and $used - $below{$id} >= 1 and $text !~ /[\x00-\x1f\x7f]/ and cols(decode('UTF-8', $text, Encode::FB_DEFAULT)) <= $C;
}

# Written over where it is.
sub overwrite_row {
  my ($id, $text) = @_;
  my $keep = $res;
  my $out = gpaint($text);
  $res = $keep;
  out("\e7\e[" . ($used - $below{$id}) . ";1H\e[2K$out\e8");
}

# ---- images ----

# Thumbnails are drawn where the terminal takes the kitty graphics protocol (Rex, kitty, Ghostty), not under tmux.
# They are text (the protocol's Unicode placeholders), so they stay with their lines in the scrollback (2); 1 places
# them on the screen instead, where they are lost once scrolled away; 0 is none. SUBAGENT_PANES_IMAGES=on, placed or
# off decides instead.
sub graphics {
  my $said = $ENV{SUBAGENT_PANES_IMAGES} // '';
  return { on => 2, placed => 1, off => 0 }->{$said} if $said =~ /^(?:on|placed|off)$/;
  return 0 if defined $ENV{TMUX};
  my $known = (($ENV{TERM_PROGRAM} // '') =~ /^(?:rex|ghostty)$/i) || defined $ENV{KITTY_WINDOW_ID} || ($ENV{TERM} // '') =~ /kitty/;
  $known ? 2 : 0;
}

# The inbox's path without .in: what the image files are named from. Undefined for any other name.
sub base { $inbox =~ /^(.*)\.in$/s ? $1 : undef }

# An image as a PNG no larger than $max pixels a side: on a Mac one made from it (whatever its kind), elsewhere the image
# itself when it is a PNG of a size to send. Answers its base64, width and height, or 0.
sub png {
  my ($k, $kind, $max, $limit) = @_;
  return $thumb{"$k $kind"} if exists $thumb{"$k $kind"};
  $thumb{"$k $kind"} = 0;
  my $base = base();
  return 0 unless defined $base;
  my ($src) = grep { -f } map { "$base.img$k.$_" } qw(png jpg jpeg gif webp);
  return 0 unless defined $src;
  my $png = $src;
  if ($^O eq 'darwin') {
    $png = "$base.img$k.$kind.png";
    push @made, $png;
    system('/bin/sh', '-c', '/usr/bin/sips -Z "$3" -s format png "$1" --out "$2" >/dev/null 2>&1', 'sh', $src, $png, $max) unless -s $png;
  }
  my $read = read_png($png, $limit) or return 0;
  $thumb{"$k $kind"} = $read;
}

# A PNG file of at most $limit bytes, as its base64, width and height; 0 for anything else.
sub read_png {
  my ($png, $limit) = @_;
  my $small_png = ($png =~ /\.png$/ and -s $png and -s _ <= $limit);
  return 0 unless $small_png and open(my $f, '<', $png);
  binmode $f;
  my $d = do { local $/; <$f> };
  close $f;
  return 0 unless defined $d and length $d > 24 and substr($d, 0, 8) eq "\x89PNG\r\n\x1a\n";
  my ($w, $h) = unpack('NN', substr($d, 16, 8));
  return 0 unless $w and $h;
  [MIME::Base64::encode_base64($d, ''), $w, $h];
}

# The columns and rows a picture takes within a box, a cell being taken as twice as tall as wide.
sub fit {
  my ($t, $maxc, $maxr) = @_;
  my $r = $maxr;
  my $c = int($r * 2 * $t->[1] / $t->[2] + 0.5) || 1;
  if ($c > $maxc) {
    $c = $maxc;
    $r = int($c * $t->[2] / $t->[1] / 2 + 0.5) || 1;
  }
  ($c, $r);
}

# A picture's data in the kitty graphics protocol, under the keys given: sent in pieces, and never answered (q=2).
sub gsend {
  my ($t, $keys) = @_;
  my ($b, $first, $seq) = ($t->[0], 1, '');
  while (length $b) {
    my $piece = substr($b, 0, 4096, '');
    $seq .= "\e_G" . ($first ? "$keys,f=100,q=2," : '') . 'm=' . (length $b ? 1 : 0) . ";$piece\e\\";
    $first = 0;
  }
  $seq;
}

# Under a sent line, a thumbnail for each image it names.
sub thumbs {
  my ($l) = @_;
  return if $tiny or !$gfx or $H < 6;
  my %done;
  for my $k ($l =~ /\[Image #(\d+)\]/g) {
    next if $done{$k}++ or $k < 1 or $k > 255;
    my $t = png($k, 'thumb', 320, 1_500_000) or next;
    my ($c, $r) = fit($t, $C - 4, $H >= 12 ? 6 : 3);
    if ($gfx == 2) { thumb_text($k, $t, $c, $r) }
    else { thumb_placed($t, $c, $r) }
  }
}

# As text: the picture is sent under the image's number, and rows of the placeholder character in that number's colour
# show it, so it scrolls and stays with its lines.
sub thumb_text {
  my ($k, $t, $c, $r) = @_;
  out(gsend($t, "a=T,U=1,i=$k,c=$c,r=$r"));
  for my $i (0 .. $r - 1) {
    my $row = chr(0x10EEEE) . chr($dia[$i]) . chr($dia[0]) . (chr(0x10EEEE) x ($c - 1));
    show('', undef, "  \e[38;5;" . $k . 'm' . encode('UTF-8', $row) . "\e[39m");
  }
}

# Placed: blank rows are taken as lines are, and the picture is put on them.
sub thumb_placed {
  my ($t, $c, $r) = @_;
  show('') for 1 .. $r;
  out("\e7\e[" . ($used - $r + 1) . ";3H" . gsend($t, "a=T,C=1,c=$c,r=$r") . "\e8");
}

# ---- log reading ----

# Reads what the log has gained and draws it; true when there was something.
sub pull {
  if (!$fh) {
    return unless -e $log;
    if (!open($fh, '<', $log)) {
      undef $fh;
      return;
    }
    binmode($fh);
    $t0 = time unless defined $t0;
  }
  elsif (!-e $log) {
    $state = 'gone' if $state ne 'gone';
    report('idle') if $as eq 'working';
    return 1;
  }
  seek($fh, 0, 1);
  my $got = 0;
  while (sysread($fh, my $chunk, 65536)) {
    $part .= $chunk;
    $got = 1;
  }
  take_lines();
  return $got;
}

# Draws each whole line read so far; the task block's lines are gathered and drawn together.
sub take_lines {
  my @blk;
  while ($part =~ s/^([^\n]*)\n//) {
    my $ln = $1;
    if ($ln =~ /^\xe2\x94\x83(?: |$)/) {
      push @blk, $ln;
      next;
    }
    end_block(\@blk);
    if ($ln =~ /^\x02/) { control($ln) }
    elsif ($ln =~ /^\x01(\S+) (.*)$/s) { group($1, $2) }
    else {
      heed($ln);
      remember($ln);
      show_line($ln);
    }
  }
  end_block(\@blk);
}

sub end_block {
  my ($blk) = @_;
  return unless @$blk;
  remember([@$blk]);
  block(@$blk);
  @$blk = ();
}

# A control line from the mod: the tokens so far, where the subagent works, or when it started.
sub control {
  my ($ln) = @_;
  $tok = $1 if $ln =~ /^\x02tokens (\d+)\s*$/;
  set_where($1) if $ln =~ /^\x02where (.*?)\s*$/;
  if ($ln =~ /^\x02since (\d+|\?)\s*$/) {
    $untimed = $1 eq '?' ? 1 : 0;
    $t0 = $1 unless $untimed;
  }
}

sub set_where {
  my ($w) = @_;
  $w =~ s/[\x00-\x1f\x7f]//g;
  $w = strip_c1($w);
  return if $w eq '';
  # The first one takes a row from the scrolling area: drawn anew, once.
  my $new = !$foot && !$tiny;
  $where = $w;
  frame() if $new;
}

# ---- keys ----

# Writes the clipboard's image to a file as PNG: true when there was one. SUBAGENT_PANES_PASTE names a command to do it
# instead (the path is its argument); else AppleScript on a Mac, wl-paste or xclip elsewhere.
sub clip {
  my ($path) = @_;
  my $own = $ENV{SUBAGENT_PANES_PASTE};
  if (defined $own and $own ne '') { system('/bin/sh', '-c', $own . ' "$1" >/dev/null 2>&1', 'sh', $path) }
  elsif ($^O eq 'darwin') { mac_clip($path) }
  else { system('/bin/sh', '-c', '{ wl-paste -t image/png || xclip -selection clipboard -t image/png -o; } > "$1" 2>/dev/null', 'sh', $path) }
  return 1 if -s $path;
  unlink $path;
  0;
}

# PNG as it is; a TIFF (what some apps copy) is converted.
sub mac_clip {
  my ($path) = @_;
  my $script = 'exec /usr/bin/osascript -e "on run argv" -e "set d to the clipboard as ' . "\xc2\xab" . 'class $1' . "\xc2\xbb" . '" -e "set f to open for access POSIX file (item 1 of argv) with write permission" -e "set eof f to 0" -e "write d to f" -e "close access f" -e "end run" "$2" >/dev/null 2>&1';
  for my $kind (['PNGf', $path], ['TIFF', "$path.tiff"]) {
    system('/bin/sh', '-c', $script, 'sh', $kind->[0], $kind->[1]);
    last if -s $path;
    if (-s "$path.tiff") { system('/bin/sh', '-c', '/usr/bin/sips -s format png "$1" --out "$2" >/dev/null 2>&1', 'sh', "$path.tiff", $path) }
    unlink "$path.tiff";
  }
}

# Ctrl+V: the clipboard's image becomes a file beside the inbox and [Image #N] in the line; the mod hands the file to the subagent.
sub paste {
  my $base = base();
  return unless $state eq 'live' and defined $base;
  my $path = "$base.img" . ($imgn + 1) . '.png';
  if (!clip($path)) {
    $hint = 'no image on the clipboard';
    return;
  }
  $imgn++;
  chmod 0600, $path;
  $img{$imgn} = $path;
  $buf .= ($buf =~ /(?:^|\s)$/ ? '' : ' ') . "[Image #$imgn] ";
}

# An image file's path in the line (what a terminal pastes for a copied or dropped image) becomes a mark as well: the
# file is copied beside the inbox, so it is there for as long as the pane is, whatever becomes of the original.
sub mark {
  my ($raw, $base) = @_;
  my $p = $raw;
  if ($p =~ /^'(.*)'$/s or $p =~ /^"(.*)"$/s) { $p = $1 }
  else { $p =~ s/\\(.)/$1/g }
  $p =~ s/^~\//$ENV{HOME}\// if defined $ENV{HOME};
  my $image_path = ($p =~ m{^/} and $p =~ /\.(png|jpe?g|gif|webp)$/i);
  return $raw unless $image_path;
  my $to = "$base.img" . ($imgn + 1) . '.' . lc $1;
  my $copied = (-f $p and -s _ and -s _ <= 20 * 1024 * 1024 and File::Copy::copy($p, $to));
  return $raw unless $copied;
  $imgn++;
  chmod 0600, $to;
  $img{$imgn} = $to;
  "[Image #$imgn]";
}

sub marks {
  my $base = base();
  return unless $state eq 'live' and defined $base;
  $buf =~ s{(?<!\S)('[^']+'|"[^"]+"|(?:\\.|[^\s\\'"])+)(?!\S)}{mark($1, $base)}ge;
  $buf .= ' ' if $buf =~ /\[Image #\d+\]$/;
}

# Enter: the line goes to the inbox.
sub send_line {
  marks();
  (my $t = $buf) =~ s/^\s+|\s+$//g;
  $buf = '';
  # The images still named in the line go with it (a unit separator before each path); the others are dropped.
  my $with = '';
  for my $k (sort { $a <=> $b } keys %img) {
    if (index($t, "[Image #$k]") >= 0) { $with .= "\x1f$img{$k}" }
    else { unlink $img{$k} }
  }
  %img = ();
  return unless $t ne '' and $state eq 'live';
  if (open(my $in, '>>', $inbox)) {
    print $in "$t$with\n";
    close $in;
    $sending = 1;
  }
}

# Backspace: an image's mark goes whole, else one character.
sub erase { $buf =~ s/\[Image #\d+\] ?$// or $buf =~ s/[\x00-\x7f\xc0-\xff][\x80-\xbf]*$// }

sub key {
  my ($bytes) = @_;
  $hint = '';
  while (length $bytes) {
    # Arrows and other escape sequences are dropped.
    next if $bytes =~ s/^\e\[[0-9;?]*[ -\/]*[@-~]// or $bytes =~ s/^\eO.// or $bytes =~ s/^\e//;
    my $c = substr($bytes, 0, 1, '');
    my $o = ord($c);
    if ($c eq "\r" or $c eq "\n") { send_line() }
    elsif ($o == 0x16) { paste() }
    elsif ($o == 0x7f or $o == 0x08) { erase() }
    elsif ($o == 0x15) { $buf = '' }
    elsif ($o == 0x09) { $buf .= ' ' }
    elsif ($o >= 0x20) { $buf .= $c if $state eq 'live' }
  }
  marks();
}

# ---- main ----

# Reads the arguments and takes the terminal over.
sub setup {
  ($log, $inbox) = @ARGV;
  die "usage: pane.pl LOG INBOX\n" unless defined $inbox;
  $| = 1;
  binmode(STDOUT);
  binmode(STDIN);
  $tty = -t STDIN;
  # -iexten: Ctrl+V reaches the viewer.
  system('stty', '-echo', '-icanon', '-isig', '-iexten', 'min', '0', 'time', '0') if $tty;
  $who = $ARGV[2] // '';
  $ask = ask_for($who);
  $gfx = graphics();
  $SIG{WINCH} = sub { $resized = 1 };
  $SIG{TERM} = $SIG{HUP} = \&leave;
}

# What the empty input line says: the subagent's name (its first word, 30 characters at most) when it has one.
sub ask_for {
  my ($name) = @_;
  $name =~ s/[\x00-\x1f\x7f]//g;
  ($name) = $name =~ /^(\S*)/;
  my $u = decode('UTF-8', $name, Encode::FB_DEFAULT);
  $name = encode('UTF-8', substr($u, 0, 30));
  $name ne '' ? "Message \@$name\xe2\x80\xa6" : 'message this subagent';
}

# One pass: a new size, the log, the clock, then whatever is typed within a tenth of a second.
sub tick_once {
  if ($resized) {
    $resized = 0;
    frame();
  }
  my $dirty = pull();
  if ($state ne 'live' and !defined $tend) {
    $tend = time;
    $dirty = 1;
  }
  if (int(time) != $tick) { status() }
  flush();
  $dirty = 1 if read_keys();
  input() if $dirty;
  flush();
}

# True when something was typed.
sub read_keys {
  my $rin = '';
  vec($rin, fileno(STDIN), 1) = 1;
  return 0 unless select(my $rout = $rin, undef, undef, 0.1);
  my $r = sysread(STDIN, my $bytes, 4096);
  if (defined $r and $r > 0) {
    key($bytes);
    return 1;
  }
  # Input that is no terminal and has ended is always ready: wait instead of spinning.
  select(undef, undef, undef, 0.1) if defined $r and !$tty;
  0;
}

sub main {
  setup();
  tick_once() while 1;
}

main() unless caller;
