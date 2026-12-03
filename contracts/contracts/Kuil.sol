// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Kuil (the shrine) and Reiryoku (REI)
/// @notice Holders stake $SHIKI and earn Reiryoku: 1 REI = 1 USDG of SHIKIGAMI usage.
///         - USDG comes in through fund() (the engine sends part of the token's trading fees every hour).
///           Each funding is split across the $SHIKI staked at that moment, pro rata.
///         - REI is minted only when a staker claims, and only against USDG already sitting here,
///           so REI supply can never exceed the USDG that backs it.
///         - REI is a normal ERC-20: keep it, send it, sell it.
///         - REI leaves the system in exactly two ways, both burning it 1:1:
///             redeemCompute: the USDG becomes sandbox balance in the SHIKIGAMI vault for any account
///             redeemAI:      the USDG goes to the AI wallet that pays the model bills, and the burn is logged
///         - Nobody, the admin included, can take the USDG out any other way. There is no withdraw.
///         - Unstaking waits COOLDOWN, so nobody can stake just before a funding and leave right after it.
///         - The stake token is set once. A new vault or AI wallet only takes effect after DELAY.
interface IERC20Min {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

interface IVault {
    function deposit(bytes20 account, uint256 amount) external;
}

contract Kuil {
    // ---------- Reiryoku (ERC-20) ----------
    string public constant name = "Reiryoku";
    string public constant symbol = "REI";
    uint8 public constant decimals = 6;   // same as USDG: 1 REI unit = 1 USDG unit
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    // ---------- shrine ----------
    struct Staker {
        uint128 staked;      // $SHIKI earning REI
        uint128 cooling;     // $SHIKI waiting to leave (earns nothing)
        uint64 unlockAt;     // when cooling can be withdrawn
        uint256 debt;        // accumulator snapshot
        uint256 owed;        // REI earned, not claimed yet
    }

    uint256 private constant ACC = 1e24;
    uint64 public constant COOLDOWN = 1 days;
    uint64 public constant DELAY = 2 days;

    IERC20Min public immutable usdg;
    IERC20Min public shiki;              // set once, at launch
    address public admin;
    address public vault;                // SHIKIGAMI vault (redeemCompute)
    address public aiWallet;             // pays the AI model bills (redeemAI)
    address public pendingVault;
    address public pendingAiWallet;
    uint64 public pendingAt;

    uint256 public accPerShare;          // REI per staked unit, scaled by ACC
    uint256 public totalStaked;
    uint256 public queued;               // funded while nobody was staked; goes to the next stakers
    uint256 public totalFunded;
    uint256 public totalOwed;            // earned by stakers, not yet claimed (still backed here)
    uint256 public totalToCompute;
    uint256 public totalToAI;
    uint256 public fundings;
    mapping(address => Staker) public stakers;

    event Staked(address indexed who, uint256 amount);
    event UnstakeRequested(address indexed who, uint256 amount, uint64 unlockAt);
    event Withdrawn(address indexed who, uint256 amount);
    event Funded(address indexed from, uint256 amount, uint256 distributed, uint256 totalStaked, uint256 indexed n);
    event Claimed(address indexed who, uint256 amount);
    event RedeemedCompute(address indexed who, bytes20 indexed account, uint256 amount);
    event RedeemedAI(address indexed who, uint256 amount, bytes32 ref);
    event StakeTokenSet(address token);
    event WalletsProposed(address vault, address aiWallet, uint64 at);
    event Wallets(address vault, address aiWallet);
    event AdminChanged(address indexed previous, address indexed next);

    error ZeroAmount();
    error ZeroAddress();
    error NotAdmin();
    error NoStakeToken();
    error AlreadySet();
    error TooEarly();
    error Nothing();
    error TransferFailed();
    error Insufficient();

    constructor(IERC20Min usdg_, address admin_, address vault_, address aiWallet_) {
        if (address(usdg_) == address(0) || admin_ == address(0) || vault_ == address(0) || aiWallet_ == address(0)) revert ZeroAddress();
        usdg = usdg_; admin = admin_; vault = vault_; aiWallet = aiWallet_;
        emit AdminChanged(address(0), admin_);
        emit Wallets(vault_, aiWallet_);
    }

    // ---------- ERC-20 ----------
    function transfer(address to, uint256 v) external returns (bool) { _move(msg.sender, to, v); return true; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; emit Approval(msg.sender, s, v); return true; }
    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) { if (a < v) revert Insufficient(); allowance[f][msg.sender] = a - v; }
        _move(f, to, v); return true;
    }
    function _move(address f, address to, uint256 v) private {
        if (to == address(0)) revert ZeroAddress();
        uint256 b = balanceOf[f]; if (b < v) revert Insufficient();
        unchecked { balanceOf[f] = b - v; balanceOf[to] += v; }
        emit Transfer(f, to, v);
    }
    function _burn(address f, uint256 v) private {
        uint256 b = balanceOf[f]; if (b < v) revert Insufficient();
        unchecked { balanceOf[f] = b - v; totalSupply -= v; }
        emit Transfer(f, address(0), v);
    }

    // ---------- staking ----------
    function _settle(Staker storage s) private {
        uint256 due = (uint256(s.staked) * accPerShare) / ACC;
        if (due > s.debt) s.owed += due - s.debt;
        s.debt = due;
    }

    function stake(uint256 amount) external {
        if (address(shiki) == address(0)) revert NoStakeToken();
        if (amount == 0) revert ZeroAmount();
        Staker storage s = stakers[msg.sender];
        _settle(s);
        _pull(shiki, msg.sender, amount);
        s.staked += uint128(amount);
        totalStaked += amount;
        s.debt = (uint256(s.staked) * accPerShare) / ACC;
        emit Staked(msg.sender, amount);
    }

    /// @notice Stops `amount` from earning now; it can be withdrawn after COOLDOWN. Adding more restarts the wait.
    function requestUnstake(uint256 amount) external {
        Staker storage s = stakers[msg.sender];
        if (amount == 0) revert ZeroAmount();
        if (amount > s.staked) revert Insufficient();
        _settle(s);
        s.staked -= uint128(amount);
        s.cooling += uint128(amount);
        s.unlockAt = uint64(block.timestamp) + COOLDOWN;
        totalStaked -= amount;
        s.debt = (uint256(s.staked) * accPerShare) / ACC;
        emit UnstakeRequested(msg.sender, amount, s.unlockAt);
    }

    function withdraw() external {
        Staker storage s = stakers[msg.sender];
        uint256 amt = s.cooling;
        if (amt == 0) revert Nothing();
        if (block.timestamp < s.unlockAt) revert TooEarly();
        s.cooling = 0; s.unlockAt = 0;
        _send(shiki, msg.sender, amt);
        emit Withdrawn(msg.sender, amt);
    }

    // ---------- funding ----------
    /// @notice Adds USDG for the stakers. Anyone may call it; the engine does every hour.
    function fund(uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        _pull(usdg, msg.sender, amount);
        totalFunded += amount;
        uint256 pot = amount + queued;
        uint256 n = ++fundings;
        if (totalStaked == 0) { queued = pot; emit Funded(msg.sender, amount, 0, 0, n); return; }
        queued = 0;
        uint256 inc = (pot * ACC) / totalStaked;
        accPerShare += inc;
        uint256 given = (inc * totalStaked) / ACC;   // what stakers can actually claim; rounding dust stays as extra backing
        totalOwed += given;
        emit Funded(msg.sender, amount, given, totalStaked, n);
    }

    function pending(address who) public view returns (uint256) {
        Staker storage s = stakers[who];
        uint256 due = (uint256(s.staked) * accPerShare) / ACC;
        return s.owed + (due > s.debt ? due - s.debt : 0);
    }

    /// @notice Mints the REI you earned. Each REI is backed 1:1 by USDG held in this contract.
    function claim() external returns (uint256 amt) {
        Staker storage s = stakers[msg.sender];
        _settle(s);
        amt = s.owed;
        // never mint past the USDG that is actually here (per-account rounding can be 1 unit high)
        uint256 bal = usdg.balanceOf(address(this));
        uint256 free = bal > totalSupply + queued ? bal - totalSupply - queued : 0;
        if (amt > free) amt = free;
        if (amt == 0) revert Nothing();
        s.owed -= amt;
        totalOwed = totalOwed > amt ? totalOwed - amt : 0;
        totalSupply += amt;
        unchecked { balanceOf[msg.sender] += amt; }
        emit Transfer(address(0), msg.sender, amt);
        emit Claimed(msg.sender, amt);
    }

    // ---------- spending REI ----------
    /// @notice Burns REI and deposits the same USDG into the SHIKIGAMI vault for `account` (sandbox seconds).
    ///         This contract is the depositor, and it has no refund call: the balance can only be spent on compute.
    function redeemCompute(bytes20 account, uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        _burn(msg.sender, amount);
        totalToCompute += amount;
        if (!usdg.approve(vault, amount)) revert TransferFailed();
        IVault(vault).deposit(account, amount);
        emit RedeemedCompute(msg.sender, account, amount);
    }

    /// @notice Burns REI for AI model usage. The USDG goes to the AI wallet that pays the model bills;
    ///         the server credits `ref` (the caller's AI account) with the same dollar amount.
    function redeemAI(uint256 amount, bytes32 ref) external {
        if (amount == 0) revert ZeroAmount();
        _burn(msg.sender, amount);
        totalToAI += amount;
        _send(usdg, aiWallet, amount);
        emit RedeemedAI(msg.sender, amount, ref);
    }

    /// @notice USDG held here vs. what it must cover. backing >= supply + owed always.
    function solvency() external view returns (uint256 backing, uint256 supply, uint256 owed, uint256 queuedNow) {
        return (usdg.balanceOf(address(this)), totalSupply, totalOwed, queued);
    }

    // ---------- admin (cannot touch USDG; changes wait DELAY) ----------
    function setStakeToken(IERC20Min token) external {
        if (msg.sender != admin) revert NotAdmin();
        if (address(shiki) != address(0)) revert AlreadySet();
        if (address(token) == address(0) || address(token) == address(usdg)) revert ZeroAddress();
        shiki = token;
        emit StakeTokenSet(address(token));
    }

    function proposeWallets(address vault_, address aiWallet_) external {
        if (msg.sender != admin) revert NotAdmin();
        if (vault_ == address(0) || aiWallet_ == address(0)) revert ZeroAddress();
        pendingVault = vault_; pendingAiWallet = aiWallet_; pendingAt = uint64(block.timestamp) + DELAY;
        emit WalletsProposed(vault_, aiWallet_, pendingAt);
    }

    function acceptWallets() external {
        if (msg.sender != admin) revert NotAdmin();
        if (pendingVault == address(0)) revert Nothing();
        if (block.timestamp < pendingAt) revert TooEarly();
        vault = pendingVault; aiWallet = pendingAiWallet;
        pendingVault = address(0); pendingAiWallet = address(0); pendingAt = 0;
        emit Wallets(vault, aiWallet);
    }

    function setAdmin(address next) external {
        if (msg.sender != admin) revert NotAdmin();
        if (next == address(0)) revert ZeroAddress();
        emit AdminChanged(admin, next);
        admin = next;
    }

    // ---------- token calls (bool or no return) ----------
    function _pull(IERC20Min t, address from, uint256 a) private {
        (bool ok, bytes memory r) = address(t).call(abi.encodeCall(IERC20Min.transferFrom, (from, address(this), a)));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }
    function _send(IERC20Min t, address to, uint256 a) private {
        (bool ok, bytes memory r) = address(t).call(abi.encodeCall(IERC20Min.transfer, (to, a)));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }
}
