#!/usr/bin/perl
# Unit tests for the viewer (bin/pane.pl): requiring it defines its functions and starts nothing.
use strict; use warnings;
use Test::More;
use File::Temp qw(tempdir);
use FindBin ();

require "$FindBin::Bin/../subagent-panes/bin/pane.pl";

# The viewer's state the tests set or read.
our ($inbox, $C, $H, $tiny, $foot, $where, $state, $untimed, $n, $buf, $imgn, %img, @seen, $task, $who);

sub plain { my ($s) = @_; $s =~ s/\e\[[0-9;]*m//g; $s }
sub slurp { open my $h, '<', $_[0] or return ''; local $/; <$h> }

# What the viewer would write now (and it is written no more).
sub written {
  my $got = '';
  local $tiny = 1;   # no synchronized update around it
  open my $h, '>', \$got or die;
  my $old = select $h;
  flush();
  select $old;
  $got;
}
sub osc { "\e]7501;state=$_[0]:app=subagent-panes$_[1]\e\\" }

my $dir = tempdir(CLEANUP => 1);
my $base = "$dir/a";
$inbox = "$base.in";

subtest 'durations and token counts' => sub {
  is(dur(59), '59s');
  is(dur(61), '1m 01s');
  is(dur(3700), '1h 01m');
  is(tokfmt(999), '999');
  is(tokfmt(1500), '1.5k');
  is(tokfmt(2_500_000), '2.5M');
};

subtest 'text' => sub {
  is(cols("a\x{4e2d}"), 3);
  is(cols("e\x{301}"), 1);
  is(cols("\x{1f600}"), 2);
  is_deeply([wrap('abcdef', 4)], ['abcd', 'ef']);
  is(clean("a\e[31mb\e]0;t\a\x07c"), 'abc');
  is(clean("a\xc2\x9bb\tc"), "ab\tc", 'C1 goes, a tab stays');
};

subtest 'footer' => sub {
  $C = 30;
  $where = "some/long/directory/name  \xe2\x8e\x87 main";
  my $f = plain(foot());
  like($f, qr/^\xe2\x80\xa6.*name  \xe2\x8e\x87main$/, 'the directory loses its start first');
  unlike($f, qr/some/);

  $where = "dir  \xe2\x8e\x87 a-branch-name-much-too-long-for-the-pane";
  $f = plain(foot());
  unlike($f, qr/dir/, 'the directory goes before the branch is cut');
  like($f, qr/^\xe2\x8e\x87a-branch.*\xe2\x80\xa6$/, 'the branch is cut last');

  $where = "d  \xe2\x8e\x87 main \xc2\xb12";
  like(foot(), qr/\e\[33m\xc2\xb12\e\[0m/, 'changes are yellow');
};

subtest 'a picture fits its box' => sub {
  is_deeply([fit([undef, 100, 100], 40, 6)], [12, 6]);
  is_deeply([fit([undef, 1000, 100], 40, 6)], [40, 2], 'a wide one is held by the columns');
};

subtest 'a finishing line ends the live state' => sub {
  for my $mark ("\xe2\x9c\x93", "\xe2\x9c\x97") {
    ($state, $n) = ('live', 2);
    paint("$mark over");
    is($state, 'done');
  }
};

subtest 'a group line replaces its entry' => sub {
  ($C, $H, $tiny, $state) = (45, 10, 0, 'live');
  @seen = ();
  group('g1', 'one');
  group('g2', 'other');
  group('g1', 'two');
  is_deeply(\@seen, ["\x01g1 two", "\x01g2 other"]);
};

subtest 'backspace takes a whole image mark' => sub {
  ($state, $buf) = ('live', 'see [Image #1] ');
  key("\x7f");
  is($buf, 'see ');
  key("\x7f");
  is($buf, 'see');
};

subtest 'Enter writes one line to the inbox' => sub {
  ($state, $buf) = ('live', '');
  key("  hello there \r");
  is(slurp($inbox), "hello there\n");
  is($buf, '');
};

subtest 'an image path that is no file stays as typed' => sub {
  is(mark('/no/such.png', $base), '/no/such.png');
  is($imgn, 0);
};

subtest 'a status report, byte for byte' => sub {
  written();
  ($task, $who) = ('Inspect coupon.js', 'tester');
  for my $s (qw(working done error idle)) {
    report($s);
    is(written(), osc($s, ':title=dGVzdGVy:msg=SW5zcGVjdCBjb3Vwb24uanM='));
  }
  report('idle');
  is(written(), '', 'the same state and text are reported once');
  $task = 'Other';
  report('idle');
  is(written(), osc('idle', ':title=dGVzdGVy:msg=T3RoZXI='), 'new text is reported again');
  $who = '';
  report('working');
  is(written(), osc('working', ':msg=T3RoZXI='), 'no title without a name');
};

subtest 'report text is short, and free of control characters' => sub {
  # Two-byte characters at odd places, so a cut by bytes would split one.
  my $long = 'a' . ("\xc3\xa9" x 5000);
  for my $case (['working', $long, $long], ['done', "a\x07b\xc2\x9bc\x9bd\ne\tf\e[31mg", "t\x07\xc2\x9b\nu"]) {
    my $s;
    ($s, $task, $who) = @$case;
    written();
    report($s);
    my $seq = written();
    cmp_ok(length $seq, '<', 4096);
    my %max = (msg => 600, title => 180);
    for my $key (qw(msg title)) {
      my ($b64) = $seq =~ /:$key=([A-Za-z0-9+\/=]*)/;
      my $bytes = MIME::Base64::decode_base64($b64 // '');
      cmp_ok(length $bytes, '<=', $max{$key}, "$key length");
      my $text = eval { Encode::decode('UTF-8', my $copy = $bytes, Encode::FB_CROAK()) };
      ok(defined $text, "$key is UTF-8");
      unlike($text // '', qr/[\x00-\x1f\x7f-\x{9f}]/, "$key has no control character");
    }
  }
};

subtest 'the lines that change the status' => sub {
  my %ends = ("\xe2\x9c\x93 completed" => 'done', "\xe2\x9c\x97 failed" => 'error', "\xe2\x9c\x93 stopped" => 'idle', "\xe2\x9c\x93 idle" => 'idle', "\xe2\x9c\x93 ended" => 'idle');
  for my $end (sort keys %ends) {
    written();
    ($task, $who) = (undef, '');
    heed('Task');
    is(written(), osc('working', ':msg=VGFzaw=='), 'the first line starts the work');
    heed("\xe2\x9c\x93 4 tests pass");
    is(written(), '', 'another line says nothing');
    heed($end);
    is(written(), osc($ends{$end}, ':msg=VGFzaw=='));
    heed("\xe2\x9c\x97 failed");
    is(written(), '', 'the report under the finishing line changes nothing');
  }
};

subtest 'a pane made late shows the true time or none' => sub {
  local $state = 'live';
  is(status_text(0, '5s'), "\xe2\x9c\xbb Working\xe2\x80\xa6 (5s)");
  control("\x02since ?");
  is(status_text(0, '5s'), "\xe2\x9c\xbb Working\xe2\x80\xa6", 'no time while it runs');
  $state = 'done';
  is(status_text(1, '0s'), '', 'nor once it has ended');
  control("\x02tokens 1500");
  unlike(status_text(1, '0s'), qr/Done in|0s/, 'the tokens alone');
  like(status_text(1, '0s'), qr/tokens$/);
  control("\x02since 1000");
  is($untimed, 0);
  like(status_text(1, '35s'), qr/^Done in 35s/);
};

done_testing;
