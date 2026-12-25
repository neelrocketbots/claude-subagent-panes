#!/usr/bin/perl
# Unit tests for the viewer (bin/pane.pl): requiring it defines its functions and starts nothing.
use strict; use warnings;
use Test::More;
use File::Temp qw(tempdir);
use FindBin ();

require "$FindBin::Bin/../subagent-panes/bin/pane.pl";

# The viewer's state the tests set or read.
our ($inbox, $C, $H, $tiny, $foot, $where, $state, $n, $buf, $imgn, %img, @seen);

sub plain { my ($s) = @_; $s =~ s/\e\[[0-9;]*m//g; $s }
sub slurp { open my $h, '<', $_[0] or return ''; local $/; <$h> }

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

done_testing;
