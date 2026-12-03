// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ShikigamiVault
/// @notice Non-custodial prepaid balance for SHIKIGAMI compute.
///         - Anyone deposits USDG for a SHIKIGAMI account (the 20-byte id printed by `shikigami account`).
///           Refund rights are kept per depositor: each wallet can only ever refund up to what it put in itself
///           (and never more than the account's unused balance). `payer` is the first depositor, shown in the console.
///         - The node can only *settle* compute that was used, up to a fixed daily cap per account, and every
///           settlement carries a unique `usage` id that can be settled only once.
///           Settled fees are split on the spot: treasuryBps to the treasury, the rest to the buyback wallet.
///         - There is NO function that lets the owner or anyone else take a user's balance.
///         - A depositor can always get the unused balance back: requestRefund, wait REFUND_DELAY
///           (so the node can settle the last seconds it already ran), then refund.
///         - A new node address and new treasury/buyback wallets only take effect after a 2-day delay,
///           so depositors can leave first if they disagree.
interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

contract ShikigamiVault {
    struct Account {
        uint128 balance;      // unused USDG (6 decimals)
        address payer;        // first depositor (informational; refund rights are per depositor, see `depositors`)
        uint64 refundAt;      // the first depositor's pending refund, mirrored here for the console (0 = none)
        uint128 refundAmount; // amount it requested
        uint64 day;           // UTC day of settledToday
        uint128 settledToday; // settled on `day`, capped by dailyCap
    }
    struct Depositor {
        uint128 credit;       // deposited by this wallet and not refunded yet: the most it can ever refund
        uint64 refundAt;      // when its requested refund can be executed (0 = none pending)
        uint128 refundAmount; // amount requested
    }

    IERC20 public immutable token;
    uint16 public immutable treasuryBps;   // share of every settlement that goes to the treasury, rest to buyback
    uint128 public immutable dailyCap;     // max the node can settle per account per UTC day
    uint64 public constant REFUND_DELAY = 10 minutes;
    uint64 public constant NODE_DELAY = 2 days;
    uint64 public constant WALLETS_DELAY = 2 days;

    // reasons a row of settleMany is skipped (SettleSkipped) instead of reverting the whole batch
    uint8 public constant SKIP_ZERO = 1;
    uint8 public constant SKIP_USAGE = 2;
    uint8 public constant SKIP_BALANCE = 3;
    uint8 public constant SKIP_CAP = 4;

    address public admin;
    address public node;
    address public pendingNode;
    uint64 public pendingNodeAt;
    address public treasury;
    address public buyback;
    address public pendingTreasury;
    address public pendingBuyback;
    uint64 public pendingWalletsAt;

    mapping(bytes20 => Account) public accounts;
    mapping(bytes20 => mapping(address => Depositor)) public depositors;
    mapping(bytes32 => bool) public usedUsage;   // every settlement id, settled at most once
    uint256 public totalBalance;   // sum of all unused balances (always backed 1:1 by tokens held here)
    uint256 public totalSettled;
    uint256 public totalToBuyback;

    event Deposit(bytes20 indexed account, address indexed from, uint256 amount);
    event Settle(bytes20 indexed account, uint256 amount, uint256 toTreasury, uint256 toBuyback, bytes32 usage);
    event SettleSkipped(bytes20 indexed account, uint256 amount, bytes32 usage, uint8 reason);
    event RefundRequested(bytes20 indexed account, address indexed payer, uint256 amount, uint64 at);
    event Refund(bytes20 indexed account, address indexed payer, uint256 amount);
    event PayerChanged(bytes20 indexed account, address indexed previous, address indexed next);
    event NodeProposed(address indexed next, uint64 at);
    event NodeChanged(address indexed previous, address indexed next);
    event WalletsProposed(address treasury, address buyback, uint64 at);
    event Wallets(address treasury, address buyback);
    event AdminChanged(address indexed previous, address indexed next);

    error ZeroAmount();
    error ZeroAccount();
    error ZeroAddress();
    error NotAdmin();
    error NotNode();
    error NotPayer();
    error TooEarly();
    error NoRefund();
    error OverBalance();
    error OverDailyCap();
    error UsageUsed();
    error LengthMismatch();
    error TransferFailed();
    error BadBps();

    constructor(IERC20 token_, address admin_, address node_, address treasury_, address buyback_, uint16 treasuryBps_, uint128 dailyCap_) {
        if (address(token_) == address(0) || admin_ == address(0) || node_ == address(0) || treasury_ == address(0) || buyback_ == address(0)) revert ZeroAddress();
        if (treasuryBps_ > 10_000) revert BadBps();
        if (dailyCap_ == 0) revert ZeroAmount();
        token = token_; treasuryBps = treasuryBps_; dailyCap = dailyCap_;
        admin = admin_; node = node_; treasury = treasury_; buyback = buyback_;
        emit AdminChanged(address(0), admin_);
        emit NodeChanged(address(0), node_);
        emit Wallets(treasury_, buyback_);
    }

    // ---------- users ----------

    /// @notice Adds `amount` USDG (approve this vault first) to `account`. The depositor can later refund up to what it put in.
    function deposit(bytes20 account, uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        if (account == bytes20(0)) revert ZeroAccount();
        Account storage a = accounts[account];
        if (a.payer == address(0)) { a.payer = msg.sender; emit PayerChanged(account, address(0), msg.sender); }
        _call(abi.encodeCall(IERC20.transferFrom, (msg.sender, address(this), amount)));
        a.balance += uint128(amount);
        depositors[account][msg.sender].credit += uint128(amount);
        totalBalance += amount;
        emit Deposit(account, msg.sender, amount);
    }

    /// @notice Starts a refund of `amount` (or everything this wallet may take, with type(uint256).max). Executable after REFUND_DELAY.
    function requestRefund(bytes20 account, uint256 amount) external {
        Account storage a = accounts[account];
        Depositor storage d = depositors[account][msg.sender];
        if (d.credit == 0) revert NotPayer();
        if (amount == 0) revert ZeroAmount();
        uint256 most = d.credit < a.balance ? d.credit : a.balance;
        uint64 at = uint64(block.timestamp) + REFUND_DELAY;
        d.refundAt = at;
        d.refundAmount = amount > most ? uint128(most) : uint128(amount);
        if (msg.sender == a.payer) { a.refundAt = at; a.refundAmount = d.refundAmount; }
        emit RefundRequested(account, msg.sender, d.refundAmount, at);
    }

    /// @notice Sends the requested refund (capped by this wallet's credit and by what is still unused) to the caller.
    function refund(bytes20 account) external {
        Account storage a = accounts[account];
        Depositor storage d = depositors[account][msg.sender];
        if (d.refundAt == 0) { if (d.credit == 0) revert NotPayer(); revert NoRefund(); }
        if (block.timestamp < d.refundAt) revert TooEarly();
        uint256 amt = d.refundAmount;
        if (amt > d.credit) amt = d.credit;
        if (amt > a.balance) amt = a.balance;
        d.refundAt = 0; d.refundAmount = 0;
        if (msg.sender == a.payer) { a.refundAt = 0; a.refundAmount = 0; }
        d.credit -= uint128(amt);
        a.balance -= uint128(amt);
        totalBalance -= amt;
        _call(abi.encodeCall(IERC20.transfer, (msg.sender, amt)));
        emit Refund(account, msg.sender, amt);
    }

    /// @notice Hands this wallet's refund rights for `account` to another address (any pending request is cancelled).
    function setPayer(bytes20 account, address next) external {
        Account storage a = accounts[account];
        Depositor storage d = depositors[account][msg.sender];
        if (d.credit == 0) revert NotPayer();
        if (next == address(0)) revert ZeroAddress();
        uint128 c = d.credit;
        delete depositors[account][msg.sender];
        depositors[account][next].credit += c;
        if (msg.sender == a.payer) { a.payer = next; a.refundAt = 0; a.refundAmount = 0; }
        emit PayerChanged(account, msg.sender, next);
    }

    // ---------- node ----------

    /// @notice Charges compute that already ran. `usage` is a unique id of this settlement (hash of the receipts being settled).
    function settle(bytes20 account, uint256 amount, bytes32 usage) external {
        if (msg.sender != node) revert NotNode();
        uint8 why = _check(account, amount, usage);
        if (why == SKIP_ZERO) revert ZeroAmount();
        if (why == SKIP_USAGE) revert UsageUsed();
        if (why == SKIP_BALANCE) revert OverBalance();
        if (why == SKIP_CAP) revert OverDailyCap();
        _settle(account, amount, usage);
    }

    /// @notice Settles many rows; a row that cannot be settled (used usage, over balance, over the daily cap) is skipped
    ///         with SettleSkipped instead of blocking the others.
    function settleMany(bytes20[] calldata accts, uint256[] calldata amounts, bytes32[] calldata usage) external {
        if (msg.sender != node) revert NotNode();
        if (accts.length != amounts.length || accts.length != usage.length) revert LengthMismatch();
        for (uint256 i; i < accts.length; i++) {
            uint8 why = _check(accts[i], amounts[i], usage[i]);
            if (why != 0) emit SettleSkipped(accts[i], amounts[i], usage[i], why);
            else _settle(accts[i], amounts[i], usage[i]);
        }
    }

    function _check(bytes20 account, uint256 amount, bytes32 usage) private view returns (uint8) {
        if (amount == 0) return SKIP_ZERO;
        if (usage == bytes32(0) || usedUsage[usage]) return SKIP_USAGE;
        Account storage a = accounts[account];
        if (amount > a.balance) return SKIP_BALANCE;
        uint256 st = a.day == uint64(block.timestamp / 1 days) ? a.settledToday : 0;
        if (st + amount > dailyCap) return SKIP_CAP;
        return 0;
    }

    function _settle(bytes20 account, uint256 amount, bytes32 usage) private {
        Account storage a = accounts[account];
        uint64 today = uint64(block.timestamp / 1 days);
        if (a.day != today) { a.day = today; a.settledToday = 0; }
        usedUsage[usage] = true;
        a.settledToday += uint128(amount);
        a.balance -= uint128(amount);
        totalBalance -= amount;
        uint256 toT = amount * treasuryBps / 10_000;
        uint256 toB = amount - toT;
        totalSettled += amount; totalToBuyback += toB;
        if (toT > 0) _call(abi.encodeCall(IERC20.transfer, (treasury, toT)));
        if (toB > 0) _call(abi.encodeCall(IERC20.transfer, (buyback, toB)));
        emit Settle(account, amount, toT, toB, usage);
    }

    // ---------- admin (cannot touch balances; every change waits 2 days) ----------

    function proposeNode(address next) external {
        if (msg.sender != admin) revert NotAdmin();
        if (next == address(0)) revert ZeroAddress();
        pendingNode = next; pendingNodeAt = uint64(block.timestamp) + NODE_DELAY;
        emit NodeProposed(next, pendingNodeAt);
    }

    function acceptNode() external {
        if (msg.sender != admin) revert NotAdmin();
        if (pendingNode == address(0)) revert ZeroAddress();
        if (block.timestamp < pendingNodeAt) revert TooEarly();
        emit NodeChanged(node, pendingNode);
        node = pendingNode; pendingNode = address(0); pendingNodeAt = 0;
    }

    function proposeWallets(address treasury_, address buyback_) external {
        if (msg.sender != admin) revert NotAdmin();
        if (treasury_ == address(0) || buyback_ == address(0)) revert ZeroAddress();
        pendingTreasury = treasury_; pendingBuyback = buyback_; pendingWalletsAt = uint64(block.timestamp) + WALLETS_DELAY;
        emit WalletsProposed(treasury_, buyback_, pendingWalletsAt);
    }

    function acceptWallets() external {
        if (msg.sender != admin) revert NotAdmin();
        if (pendingTreasury == address(0)) revert ZeroAddress();
        if (block.timestamp < pendingWalletsAt) revert TooEarly();
        treasury = pendingTreasury; buyback = pendingBuyback;
        pendingTreasury = address(0); pendingBuyback = address(0); pendingWalletsAt = 0;
        emit Wallets(treasury, buyback);
    }

    function setAdmin(address next) external {
        if (msg.sender != admin) revert NotAdmin();
        if (next == address(0)) revert ZeroAddress();
        emit AdminChanged(admin, next);
        admin = next;
    }

    /// @dev Works with tokens that return a bool and with those that return nothing.
    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = address(token).call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
