'use strict';
'require view';
'require form';
'require ui';
'require rpc';
'require pbr-lite.common as pb';

// /luci-static/resources/view/pbr-lite/advanced.js
//
// 高级设置页：打标值、路由层、nft 对象。
//
// 为什么单独一页：这三组正常用不到（默认值就是对的），混在日常开关里
// 一是页面太长、二是改错代价大 —— 打标值改错会让打标流量从主表出去，
// 集合名改错会让旧集合残留。分开之后「分流设置」只留日常能碰的东西。
//
// 流程骨架与分流设置完全一样（pb.settingsPage），这里只描述分节。

var OWN = [ 'mark', 'route', 'nft' ];

return view.extend(pb.settingsPage({
	title: _('高级设置'),
	descr: _('内核数据面参数，默认即适用绝大多数场景。'),

	own: OWN,

	// 打标值与保留掩码的位不能重叠 —— 语义校验在 common 里做
	markCheck: true,
	// 改 mark.* 要手打 CONFIRM 才继续
	confirmMark: true,

	header: function(page) {
		var st   = page.status || {};
		var cfg  = st.config || {};
		var rt   = st.runtime || {};
		var live = page.live || {};

		var warn = pb.banner('warn',
			_('数据面约定值与旁路由及 fw4 强耦合；修改打标值需输入 CONFIRM 确认。'));

		var items = [
			pb.tag(_('当前生效参数'), 'accent'),
			E('span', { 'class': 'pb-muted' }, [
				_('打标 '),
				E('code', {}, (live.MARK_VALUE || cfg.mark_value || '0x010000') + ' / ' + (live.MARK_MASK || '0xff00ffff'))
			]),
			E('span', { 'class': 'pb-muted' }, [
				_('路由 '),
				E('code', {}, 'table ' + (cfg.table_id || '250') + ' (' + (cfg.table_name || 'pbrlite') + ') · pref ' + (live.PREF || '28000'))
			]),
			pb.tag(rt.offload_detail || _('软件转发'),
				rt.offload_detail ? 'accent' : 'idle'),
			pb.tag(cfg.bypass_offload == 1 ? _('跳过 offload：开') : _('跳过 offload：关'),
				cfg.bypass_offload == 1 ? 'ok' : 'idle'),
			pb.tag(cfg.send_redirects == 1
				? _('ICMP Redirect：开（已发 %s）').format(
					String(+(rt.out_redirects || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ','))
				: _('ICMP Redirect：关'),
				cfg.send_redirects == 1 ? 'warn' : 'idle')
		];

		var strip = E('div', {
			'class': 'pb-strip',
			'style': '--pb-c:var(--pb-c-accent)'
		}, [
			E('div', { 'class': 'pb-strip-items' }, items)
		]);

		return [ warn, strip ];
	},

	build: function(m, page) {
		var s, o;

		// ---------------- 打标
		s = m.section(form.NamedSection, 'mark', 'mark', _('打标值'));
		s.description = _('打标值与保留掩码的位不可重叠，默认适配 dae。');

		o = s.option(form.Value, 'value', _('打标值'));
		o.default = '0x010000';
		o.rmempty = false;
		o.placeholder = '0x010000';
		o.validate = function(section_id, value) {
			return /^0x[0-9a-fA-F]{1,8}$/.test(value) ? true : _('必须形如 0x010000');
		};

		o = s.option(form.Value, 'keep_mask', _('保留掩码'));
		o.default = '0xff00ffff';
		o.rmempty = false;
		o.placeholder = '0xff00ffff';
		o.validate = function(section_id, value) {
			return /^0x[0-9a-fA-F]{1,8}$/.test(value) ? true : _('必须形如 0xff00ffff');
		};

		// ---------------- 路由层
		s = m.section(form.NamedSection, 'route', 'route', _('路由层'));
		s.description = _('仅重装 ip rule 与路由表，约 1 秒生效。');

		o = s.option(form.Value, 'table_id', _('路由表号'));
		o.default = '250';
		o.rmempty = false;
		o.datatype = 'range(1,252)';

		o = s.option(form.Value, 'table_name', _('路由表名'));
		o.default = 'pbrlite';
		o.rmempty = false;
		o.validate = function(section_id, value) {
			// 与后端 RNAME 一致：数字开头会被 ip 当成表号直接解析
			return /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(value)
				? true : _('必须字母或下划线开头，只含字母数字下划线，≤32 字符');
		};

		o = s.option(form.Value, 'pref', _('规则优先级'));
		o.default = '28000';
		o.rmempty = false;
		o.datatype = 'range(1,32765)';

		o = s.option(form.Flag, 'bypass_offload', _('策略流跳过 flow offload'));
		o.default = '1';
		o.rmempty = false;
		o.description = _('仅打标连接跳过卸载，不影响国内直连吃硬件加速；同 LAN 单臂建议开启。');

		o = s.option(form.Flag, 'send_redirects', _('允许单臂 ICMP Redirect'));
		o.default = '0';
		o.rmempty = false;
		o.description = _('开启后允许 LAN 口发送 ICMP Redirect，将支持重定向的终端（如 Windows/macOS/Linux）代理上行二层直连旁路由；前提是旁路由侧已设 send_redirects=0 且已做 SNAT。切换规则后若需立即清缓存：Windows 执行 netsh interface ipv4 delete destinationcache；macOS 先用 netstat -rn -f inet | grep D 查看动态条目，再执行 sudo route delete -host <目标IP>（切勿使用 route -n flush，会误删默认路由）。');

		o = s.option(form.Value, 'redirect_number', _('Redirect 次数上限'));
		o.default = '10000';
		o.rmempty = false;
		o.datatype = 'range(1,1000000)';
		o.depends('send_redirects', '1');
		o.description = _('内核 net.ipv4.route.redirect_number（默认 10000；Linux 原生默认仅 9，达到上限后将静默停止发送）。');

		o = s.option(form.Value, 'redirect_load', _('Redirect 退避基数'));
		o.default = '0';
		o.rmempty = false;
		o.datatype = 'range(0,100000)';
		o.depends('send_redirects', '1');
		o.description = _('内核 net.ipv4.route.redirect_load（单位 jiffies，默认 0 不限速；若内网有较多忽略 Redirect 的手机/主机，可设 2~5 启用指数退避减少无效 ICMP 发包）。');

		o = s.option(form.Value, 'redirect_silence', _('Redirect 静默周期'));
		o.default = '1';
		o.rmempty = false;
		o.datatype = 'range(1,1000000)';
		o.depends('send_redirects', '1');
		o.description = _('内核 net.ipv4.route.redirect_silence（单位 jiffies，默认 1；配合退避基数设为 2~5 时建议改用 200~5120 复位计数）。');

		// ---------------- nft 对象
		s = m.section(form.NamedSection, 'nft', 'nft', _('nft 对象'));
		s.description = _('集合改名会自动清理旧集合；include 须在 ruleset-post 目录。');

		o = s.option(form.Value, 'set_src', _('源集合名'));
		o.default = 'pbrlite_src';
		o.rmempty = false;
		o.validate = function(section_id, value) {
			return /^[a-zA-Z0-9_]{1,32}$/.test(value) ? true : _('只能字母数字下划线，≤32 字符');
		};

		o = s.option(form.Value, 'set_dst', _('直连集合名'));
		o.default = 'pbrlite_direct';
		o.rmempty = false;
		o.validate = function(section_id, value) {
			return /^[a-zA-Z0-9_]{1,32}$/.test(value) ? true : _('只能字母数字下划线，≤32 字符');
		};

		o = s.option(form.Value, 'include', _('include 路径'));
		o.default = '/usr/share/nftables.d/ruleset-post/30-pbr-lite.nft';
		o.rmempty = false;
		o.validate = function(section_id, value) {
			return /^\/usr\/share\/nftables\.d\/ruleset-post\/[A-Za-z0-9_.-]{1,80}\.nft$/.test(value)
				? true : _('必须在 /usr/share/nftables.d/ruleset-post/ 下且以 .nft 结尾');
		};
	}
}));
